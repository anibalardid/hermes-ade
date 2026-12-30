use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::process::CommandExt,
    process::{Command, Stdio},
    time::Duration,
};

#[cfg(target_os = "macos")]
mod desktop_ui;

fn endpoint() -> Result<Value> {
    let v: Value = serde_json::from_slice(&fs::read(hermes_ade::home()?.join("endpoint.json"))?)?;
    ensure!(
        v["version"] == hermes_ade::VERSION,
        "Incompatible service version"
    );
    ensure!(
        v["origin"] == format!("http://127.0.0.1:{}", hermes_ade::port()?),
        "Different ADE_PORT in use"
    );
    ensure!(v["key"].is_string(), "Invalid service credentials");
    Ok(v)
}

fn stop_service() -> Result<()> {
    let home = hermes_ade::home()?;
    let lock = fs::File::create(home.join("service.lock"))?;
    if lock.try_lock().is_ok() {
        return Ok(());
    }
    let v = endpoint()?;
    ensure!(
        v["build"].is_string(),
        "Legacy service: quit the old app and stop hermes-aded in Activity Monitor first."
    );
    let origin = v["origin"].as_str().unwrap();
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let reply: Value = agent
        .post(format!("{origin}/v1"))
        .header("origin", origin)
        .header(
            "authorization",
            format!("Bearer {}", v["key"].as_str().unwrap()),
        )
        .send_json(json!({"op":"shutdown","confirmed":true}))?
        .body_mut()
        .read_json()?;
    ensure!(reply["busy"] == false, "Service busy");
    for _ in 0..120 {
        if lock.try_lock().is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    bail!("Timed out waiting for the background service to stop")
}

fn connect() -> Result<Value> {
    let home = hermes_ade::home()?;
    let file = home.join("endpoint.json");
    let lock = fs::File::create(home.join("service.lock"))?;
    let mut child = None;
    if lock.try_lock().is_ok() {
        if file.try_exists()? {
            fs::remove_file(&file)?;
        }
        drop(lock);
        let exe = std::env::current_exe()?.with_file_name("hermes-aded");
        let log = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(home.join("daemon.log"))?;
        child = Some(
            Command::new(exe)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(log)
                .process_group(0)
                .spawn()?,
        );
    }
    for _ in 0..120 {
        if let Some(s) = child.as_mut()
            && s.try_wait()?.is_some()
        {
            bail!("Service stopped. See {}", home.join("daemon.log").display())
        }
        if file.try_exists()? {
            if let Some(mut process) = child.take() {
                std::thread::spawn(move || {
                    let _ = process.wait();
                });
            }
            return endpoint();
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    bail!("Service startup timed out")
}

fn service(action: &str) -> Result<Option<Value>> {
    match action {
        "stop" => {
            stop_service()?;
            return Ok(None);
        }
        "restart" => {
            stop_service()?;
        }
        "start" => {}
        _ => bail!("Unknown service action"),
    }
    Ok(Some(connect()?))
}

// Print only the requested conversation, even when the desktop service is offline.
fn print_session(reference: &str) -> Result<()> {
    let state: Value = serde_json::from_slice(&fs::read(hermes_ade::home()?.join("state.json"))?)?;
    let chats = state["chats"].as_object().context("Invalid workspace")?;
    let (id, chat) = if let Some(id) = reference.strip_prefix("ade:") {
        chats.get_key_value(id)
    } else {
        let mut matches = chats.iter().filter(|(_, c)| c["sid"] == reference);
        let found = matches.next();
        ensure!(
            matches.next().is_none(),
            "Multiple matches. Use the ADE session ID."
        );
        found
    }
    .context("Session not found in this ADE workspace")?;
    let project = &state["projects"][chat["project"].as_str().context("Missing project")?];
    let mut messages = Vec::new();
    for m in chat["messages"].as_array().context("Missing messages")? {
        let mut row = json!({"role":m["role"],"time":m["time"]});
        match m["role"].as_str() {
            Some("user" | "assistant") => row["content"] = m["content"].clone(),
            Some("tool") if m["kind"] != "think" => {
                for field in ["kind", "status", "title"] {
                    row[field] = m[field].clone();
                }
            }
            Some("thought" | "tool") => row["role"] = json!("thought"),
            _ => continue,
        }
        messages.push(row);
    }
    println!(
        "{}",
        json!({
            "id":format!("ade:{id}"),
            "hermesSessionId":chat["sid"],"profile":chat["profile"],"title":chat["title"],
            "project":project["name"],"host":project["host"],"root":project["root"],
            "state":chat["state"],"messages":messages
        })
    );
    Ok(())
}

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some("session") {
        let id = args.next().unwrap_or_default();
        ensure!(
            !id.is_empty() && args.next().is_none(),
            "Usage: hermes-ade session <ID>"
        );
        return print_session(&id);
    }
    desktop()
}

#[cfg(target_os = "macos")]
fn desktop() -> Result<()> {
    use muda::{
        AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem as Item, Submenu,
        accelerator::{Accelerator, Code, Modifiers},
    };
    use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
    use std::os::unix::fs::MetadataExt;
    use tao::{
        dpi::LogicalSize,
        event::{Event, StartCause, WindowEvent},
        event_loop::{ControlFlow, EventLoopBuilder},
        window::WindowBuilder,
    };
    enum Action {
        Run(String),
        Ready(Result<Option<Value>>),
        Language(bool),
        Tray([usize; 3]),
        NotificationStatus(String),
        SettingsShortcut(bool),
        PickDirectory(String),
        Browser(Value),
        BrowserStatus(Value),
        Dictate(Value),
        Speech(Value),
    }
    // Save the installed path before a rebuild moves the old bundle away.
    let executable = std::env::current_exe()?;
    let installed = fs::metadata(&executable)?;
    let ui = desktop_ui::serve(hermes_ade::port()?)?;
    let events = EventLoopBuilder::<Action>::with_user_event().build();
    let proxy = events.create_proxy();
    let send = proxy.clone();
    MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
        let _ = send.send_event(Action::Run(event.id.0));
    }));
    let window = WindowBuilder::new()
        .with_title("Hermes ADE")
        .with_inner_size(LogicalSize::new(1360, 840))
        .with_maximized(true)
        .build(&events)?;
    let menu = Menu::new();
    let app = Submenu::new("Hermes ADE", true);
    let about = Item::about(
        Some("About Hermes ADE"),
        Some(AboutMetadata {
            name: Some("Hermes ADE".into()),
            version: Some(env!("CARGO_PKG_VERSION").into()),
            credits: Some("The long-awaited love child of Hermes Agent and Orca.\n\nBuilt for Hermes Agent fans who love the way Orca organizes their work.".into()),
            ..Default::default()
        }),
    );
    let settings = MenuItem::with_id("settings", "Settings…", false, None);
    let hide = Item::hide(Some("Hide Hermes ADE"));
    let hide_others = Item::hide_others(None);
    let show_all = Item::show_all(None);
    let quit = MenuItem::with_id(
        "quit",
        "Quit Hermes ADE",
        true,
        Some(Accelerator::new(Some(Modifiers::SUPER), Code::KeyQ)),
    );
    let reload = MenuItem::with_id("reload", "Reload UI", true, None);
    app.append_items(&[
        &about,
        &Item::separator(),
        &settings,
        &reload,
        &Item::separator(),
        &hide,
        &hide_others,
        &show_all,
        &Item::separator(),
        &quit,
    ])?;
    let edit = Submenu::new("Edit", true);
    edit.append_items(&[
        &Item::undo(None),
        &Item::redo(None),
        &Item::cut(None),
        &Item::copy(None),
        &Item::paste(None),
        &Item::select_all(None),
    ])?;
    let service_menu = Submenu::new("Service", true);
    let status = MenuItem::new("Connecting…", false, None);
    let start = MenuItem::with_id("start", "Start Background Service", true, None);
    let restart = MenuItem::with_id("restart", "Restart Background Service…", true, None);
    let stop = MenuItem::with_id("stop", "Stop Background Service…", true, None);
    service_menu.append_items(&[&status, &Item::separator(), &start, &restart, &stop])?;
    menu.append_items(&[&app, &edit, &service_menu])?;
    menu.init_for_nsapp();
    let show = MenuItem::with_id("show", "Open Hermes ADE", true, None);
    let activity = MenuItem::with_id("activity", "Agent Activity", false, None);
    let attention = MenuItem::with_id("attention", "Needs attention", false, None);
    let completed = MenuItem::with_id("completed", "Completed", false, None);
    let clear = MenuItem::with_id("clear", "Mark completed tasks as read", false, None);
    let tray_menu = Menu::with_items(&[
        &show,
        &Item::separator(),
        &activity,
        &attention,
        &completed,
        &clear,
        &Item::separator(),
        &settings,
        &reload,
        &Item::separator(),
        &quit,
    ])?;
    // AppKit must have entered its event loop before registering the status item.
    let create_tray = move |counts| -> Result<tray_icon::TrayIcon> {
        let tray = tray_icon::TrayIconBuilder::new()
            .with_menu(Box::new(tray_menu.clone()))
            .with_tooltip("Hermes ADE")
            .with_icon(desktop_ui::icon(counts)?)
            .with_icon_as_template(false)
            .build()?;
        if let Some(item) = tray.ns_status_item() {
            item.setVisible(true);
        }
        Ok(tray)
    };
    let mut tray = None;
    let mut counts = [0; 3];
    let update_tray =
        move |[waiting, done, running]: [usize; 3], spanish: bool, connected: bool| {
            activity.set_enabled(connected);
            activity.set_text(if spanish {
                format!("Actividad · {running} en curso")
            } else {
                format!("Agent Activity · {running} running")
            });
            attention.set_text(if spanish {
                format!("Requieren atención ({waiting})")
            } else {
                format!("Needs attention ({waiting})")
            });
            completed.set_text(if spanish {
                format!("Finalizadas ({done})")
            } else {
                format!("Completed ({done})")
            });
            attention.set_enabled(waiting != 0);
            completed.set_enabled(done != 0);
            clear.set_text(if spanish {
                "Marcar tareas finalizadas como leídas"
            } else {
                "Mark completed tasks as read"
            });
            clear.set_enabled(done != 0);
        };
    let splash_proxy = proxy.clone();
    let splash =
        move |window: &tao::window::Window, message: &str, retry: bool| -> Result<wry::WebView> {
            let send = splash_proxy.clone();
            let html = include_str!("../ui/startup.html")
                .replace("{{icon}}", include_str!("../ui/hermes.svg"))
                .replace("{{retry}}", if retry { "" } else { "hidden" })
                .replace(
                    "{{message}}",
                    &message
                        .replace('&', "&amp;")
                        .replace('<', "&lt;")
                        .replace('>', "&gt;"),
                );
            Ok(wry::WebViewBuilder::new()
                .with_html(html)
                .with_ipc_handler(move |req| {
                    if req.body() == "start" {
                        let _ = send.send_event(Action::Run("start".into()));
                    }
                })
                .build(window)?)
        };
    let workspace_proxy = proxy.clone();
    let workspace_url = ui.clone();
    let dictation_available = executable.with_file_name("dictate").is_file();
    let workspace = move |window: &tao::window::Window, v: Value| -> Result<wry::WebView> {
        let url = workspace_url.clone();
        let send = workspace_proxy.clone();
        let init = format!(
            "if (location.href==={} && window===top) {{window.adeKey={};window.adeVersion={};window.adeBrowser=true;window.adeDictation={dictation_available};}}",
            serde_json::to_string(&url)?,
            v["key"],
            json!(env!("CARGO_PKG_VERSION"))
        );
        Ok(wry::WebViewBuilder::new()
            .with_url(&url)
            .with_background_throttling(wry::BackgroundThrottlingPolicy::Disabled)
            .with_initialization_script(&init)
            .with_ipc_handler(move |req| {
                if req.uri().to_string() != url {
                    return;
                }
                let action = match req.body().as_str() {
                    lang @ ("en" | "es") => Action::Language(lang == "es"),
                    "settings:default" => Action::SettingsShortcut(true),
                    "settings:custom" => Action::SettingsShortcut(false),
                    msg if dictation_available && msg.starts_with("dictate:") => {
                        match serde_json::from_str(&msg[8..]) {
                            Ok(request) => Action::Dictate(request),
                            Err(_) => return,
                        }
                    }
                    msg if msg.starts_with("browser:") => match serde_json::from_str(&msg[8..]) {
                        Ok(request) => Action::Browser(request),
                        Err(_) => return,
                    },
                    msg @ ("saved:reload" | "saved:quit") => Action::Run(msg.into()),
                    msg @ ("restore-icon"
                    | "notifications:status"
                    | "notifications:request"
                    | "notifications:test-sound"
                    | "notifications:test-silent"
                    | "notifications:settings") => Action::Run(msg.into()),
                    msg if msg.starts_with("tray:") => match serde_json::from_str(&msg[5..]) {
                        Ok(counts) => Action::Tray(counts),
                        Err(_) => return,
                    },
                    msg => match msg.strip_prefix("folder:") {
                        Some(path) => Action::PickDirectory(path.to_owned()),
                        None => return,
                    },
                };
                let _ = send.send_event(action);
            })
            // WebKit applies this to sandboxed subframes too.
            .with_navigation_handler(|target| {
                target.starts_with("https://")
                    || target.starts_with("http://")
                    || target == "about:blank"
            })
            .with_new_window_req_handler(|url, _| {
                if url.starts_with("https://") || url.starts_with("http://") {
                    std::thread::spawn(move || {
                        let _ = Command::new("/usr/bin/open").arg(url).status();
                    });
                }
                wry::NewWindowResponse::Deny
            })
            .build(window)?)
    };
    let mut webview = Some(splash(&window, "", false)?);
    let mut browser = desktop_ui::Browser::default();
    let mut microphone = None;
    let mut busy = false;
    let mut spanish = false;
    let mut connected = false;
    let mut previous_build = false;
    let mut default_shortcut = false;
    let mut checking_notifications = false;
    proxy.send_event(Action::Run("start".into())).ok();
    events.run(move |event, _, flow| {
        let _keep = (&webview, &menu);
        *flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                tray = create_tray(counts).map_err(|e| eprintln!("Menu bar: {e}")).ok();
            }
            Event::UserEvent(Action::Dictate(request)) if connected => {
                microphone.take();
                if request["start"] == true && let Some(id) = request["id"].as_str() {
                    let id = id.to_owned();
                    let send = proxy.clone();
                    microphone = desktop_ui::dictate(&executable, spanish, move |event| {
                        let _ = send.send_event(Action::Speech(json!({"id":id,"event":event})));
                    }).ok();
                    if microphone.is_none() {
                        let _ = proxy.send_event(Action::Speech(json!({"id":request["id"],"event":{"error":"unavailable"}})));
                    }
                }
            }
            Event::UserEvent(Action::Speech(detail)) => {
                if let Some(view) = &webview && view.url().is_ok_and(|url| url == ui) {
                    let _ = view.evaluate_script(&format!("window.dispatchEvent(new CustomEvent('ade-speech',{{detail:{detail}}}))"));
                }
            }
            Event::UserEvent(Action::Browser(request)) if connected => {
                let send = proxy.clone();
                if browser.update(&window, &request, move |status| {
                    let _ = send.send_event(Action::BrowserStatus(status));
                }).is_err() {
                    let _ = proxy.send_event(Action::BrowserStatus(json!({"id":request["id"],"error":true})));
                }
            }
            Event::UserEvent(Action::BrowserStatus(status)) => {
                if let Some(view) = &webview && view.url().is_ok_and(|url| url == ui) {
                    let _ = view.evaluate_script(&format!("window.dispatchEvent(new CustomEvent('ade-browser',{{detail:{status}}}))"));
                }
            }
            Event::UserEvent(Action::Run(action)) if action == "restore-icon" => {
                drop(tray.take());
                tray = create_tray(counts).ok();
                if let Some(view) = &webview {
                    let _ = view.evaluate_script(&format!("window.dispatchEvent(new CustomEvent('ade-icon',{{detail:{}}}))",tray.is_some()));
                }
            }
            Event::UserEvent(Action::Run(action)) if action == "notifications:settings" => {
                let _ = Command::new("/usr/bin/open")
                    .arg("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=local.hermes.ade.alerts")
                    .spawn();
            }
            Event::UserEvent(Action::Run(action)) if action.starts_with("notifications:") && !checking_notifications => {
                checking_notifications = true;
                let send = proxy.clone();
                let path = executable.clone();
                std::thread::spawn(move || {
                    let result = desktop_ui::notification_status(&path, &action, spanish)
                        .unwrap_or_else(|_| if action.starts_with("notifications:test-") { "failed" } else { "unavailable" }.into());
                    let _ = send.send_event(Action::NotificationStatus(result));
                });
            }
            Event::UserEvent(Action::NotificationStatus(status)) => {
                checking_notifications = false;
                if let Some(view) = &webview && view.url().is_ok_and(|url| url==ui) {
                    let _ = view.evaluate_script(&format!("window.dispatchEvent(new CustomEvent('ade-notifications',{{detail:{}}}))",json!(status)));
                }
            }
            Event::Reopen { .. } => {
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
            }
            Event::UserEvent(Action::Language(es)) => {
                spanish = es;
                show.set_text(if es {"Abrir Hermes ADE"} else {"Open Hermes ADE"});
                update_tray(counts, es, connected);
                about.set_text(if es {"Acerca de Hermes ADE"} else {"About Hermes ADE"});
                settings.set_text(if es {"Ajustes…"} else {"Settings…"});
                hide.set_text(if es {"Ocultar Hermes ADE"} else {"Hide Hermes ADE"});
                hide_others.set_text(if es {"Ocultar las demás"} else {"Hide Others"});
                show_all.set_text(if es {"Mostrar todo"} else {"Show All"});
                quit.set_text(if es {"Salir de Hermes ADE"} else {"Quit Hermes ADE"});
                reload.set_text(if es {"Recargar interfaz"} else {"Reload UI"});
                edit.set_text(if es {"Edición"} else {"Edit"});
                service_menu.set_text(if es {"Servicio"} else {"Service"});
                start.set_text(if es {"Iniciar servicio en segundo plano"} else {"Start Background Service"});
                restart.set_text(if es {"Reiniciar servicio en segundo plano…"} else {"Restart Background Service…"});
                stop.set_text(if es {"Detener servicio en segundo plano…"} else {"Stop Background Service…"});
                if connected {
                    status.set_text(match (es, previous_build) {
                        (true,true) => "Activo · versión anterior",
                        (false,true) => "Running · previous build",
                        (true,false) => "Activo",
                        (false,false) => "Running",
                    });
                }
            }
            Event::UserEvent(Action::SettingsShortcut(default)) => {
                if default != default_shortcut {
                    default_shortcut = default;
                    let shortcut = default.then(|| Accelerator::new(Some(Modifiers::SUPER), Code::Comma));
                    let _ = settings.set_accelerator(shortcut);
                    // Muda 0.17 leaves the old macOS key equivalent on an existing item.
                    if !default && app.remove(&settings).is_ok() {
                        let _ = app.insert(&settings, 2);
                    }
                }
                settings.set_enabled(connected && !busy);
            }
            Event::UserEvent(Action::Tray(next)) => {
                if next[..2] != counts[..2]
                    && let Some(tray) = &tray
                    && let Ok(icon) = desktop_ui::icon(next) {
                    let _ = tray.set_icon(Some(icon));
                }
                counts = next;
                update_tray(counts, spanish, connected);
            }
            Event::UserEvent(Action::Run(action)) if matches!(action.as_str(), "show" | "settings" | "activity" | "attention" | "completed" | "clear") => {
                if action != "clear" {
                    window.set_visible(true);
                    window.set_minimized(false);
                    window.set_focus();
                }
                if connected && !busy && let Some(view) = &webview {
                    if action == "settings" {
                        let _ = view.evaluate_script("window.dispatchEvent(new Event('ade-settings'))");
                    } else if action != "show" {
                        let _ = view.evaluate_script(&format!("window.dispatchEvent(new CustomEvent('ade-tray',{{detail:'{action}'}}))"));
                    }
                }
            }
            Event::UserEvent(Action::PickDirectory(path)) if connected && !busy => {
                if let Some(view) = &webview {
                    let mut picker = FileDialog::new().set_parent(&window)
                        .set_title(if spanish {"Elegir directorio"} else {"Choose directory"});
                    if let Some(relative) = path.strip_prefix("~/") {
                        if let Some(home) = std::env::var_os("HOME") {
                            picker = picker.set_directory(std::path::PathBuf::from(home).join(relative));
                        }
                    } else if path.starts_with('/') {
                        picker = picker.set_directory(path);
                    }
                    let selected = picker.pick_folder();
                    if let Ok(url) = view.url() && url == ui {
                        let path = json!(selected.as_deref().and_then(|p| p.to_str()));
                        let _ = view.evaluate_script(&format!("window.dispatchEvent(new CustomEvent('ade-directory',{{detail:{path}}}))"));
                    }
                }
            }
            Event::UserEvent(Action::Run(action)) if !busy && matches!(action.as_str(), "start" | "stop" | "restart") => {
                if action == "start" {
                    window.set_visible(true);
                    window.set_focus();
                }
                if action != "start" {
                    let title = match (spanish, action.as_str()) {
                        (true, "stop") => "¿Detener el servicio de Hermes ADE?",
                        (true, _) => "¿Reiniciar el servicio de Hermes ADE?",
                        (false, "stop") => "Stop Hermes ADE background service?",
                        (false, _) => "Restart Hermes ADE background service?",
                    };
                    let warning = if spanish {
                        "Guarda tu trabajo antes de continuar. Se cerrarán las terminales, se desconectarán los móviles y podrían interrumpirse los agentes."
                    } else {
                        "Save your work before continuing. This closes terminals, disconnects mobile devices and may interrupt agent turns."
                    };
                    let confirmation = MessageDialog::new()
                        .set_parent(&window)
                        .set_level(MessageLevel::Warning)
                        .set_title(title)
                        .set_description(warning)
                        .set_buttons(MessageButtons::OkCancel);
                    if confirmation.show() != MessageDialogResult::Ok { return; }
                }
                busy = true;
                settings.set_enabled(false);
                service_menu.set_enabled(false);
                let worker = proxy.clone();
                std::thread::spawn(move || {
                    let _ = worker.send_event(Action::Ready(service(&action)));
                });
            }
            Event::UserEvent(Action::Ready(outcome)) => {
                busy = false;
                service_menu.set_enabled(true);
                if let Err(error) = &outcome && connected && endpoint().is_ok() {
                    settings.set_enabled(true);
                    MessageDialog::new().set_parent(&window).set_title("Hermes ADE").set_description(error.to_string()).show();
                    return;
                }
                connected = matches!(outcome, Ok(Some(_)));
                let _ = proxy.send_event(Action::Tray([0; 3]));
                start.set_enabled(!connected);
                restart.set_enabled(connected || outcome.is_err());
                stop.set_enabled(connected || outcome.is_err());
                browser = desktop_ui::Browser::default();
                microphone.take();
                drop(webview.take());
                let next = match outcome {
                    Ok(Some(v)) => {
                        previous_build = v["build"].as_str() != hermes_ade::service_build().ok().as_deref();
                        let _ = proxy.send_event(Action::Language(spanish));
                        workspace(&window, v)
                    }
                    Ok(None) => {
                        status.set_text(if spanish {"Detenido"} else {"Stopped"});
                        splash(&window, "stopped", true)
                    }
                    Err(error) => {
                        status.set_text(if spanish {"Error de conexión"} else {"Connection failed"});
                        splash(&window, &error.to_string(), true)
                    }
                };
                webview = next.map_err(|e| {
                    MessageDialog::new().set_parent(&window).set_title("Hermes ADE").set_description(e.to_string()).show();
                }).ok();
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                let _ = proxy.send_event(Action::Run("quit".into()));
            }
            Event::UserEvent(Action::Run(action)) if matches!(action.as_str(), "reload" | "quit") => {
                microphone.take();
                if connected && let Some(view) = &webview && view.url().is_ok_and(|url| url == ui)
                    && view.evaluate_script(&format!("window.adeExit ? window.adeExit('{action}') : window.ipc.postMessage('saved:{action}')")).is_ok() {
                    return;
                }
                let _ = proxy.send_event(Action::Run(format!("saved:{action}")));
            }
            Event::UserEvent(Action::Run(action)) if action == "saved:quit" => *flow = ControlFlow::Exit,
            Event::UserEvent(Action::Run(action)) if action == "saved:reload" => {
                browser = desktop_ui::Browser::default();
                // Keep the NSStatusItem alive across ordinary WebView reloads.
                if fs::metadata(&executable).is_ok_and(|file|
                    (file.dev(), file.ino()) == (installed.dev(), installed.ino()))
                    && connected && let Some(view) = &webview
                    && view.url().is_ok_and(|url| url == ui)
                    && view.evaluate_script("location.reload()").is_ok() {
                    return;
                }
                // A new bundle needs a fresh AppKit process. exec() would
                // replace the process without releasing the old menu item.
                match Command::new(&executable).spawn() {
                    Ok(_) => {
                        drop(tray.take());
                        *flow = ControlFlow::Exit;
                    }
                    Err(error) => {
                        MessageDialog::new().set_parent(&window).set_title("Hermes ADE").set_description(error.to_string()).show();
                    }
                }
            }
            _ => {}
        }
    })
}

#[cfg(not(target_os = "macos"))]
fn desktop() -> Result<()> {
    connect()?;
    Ok(())
}
