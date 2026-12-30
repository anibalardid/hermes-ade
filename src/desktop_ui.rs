use anyhow::{Result, ensure};
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::Value;
use std::net::{Ipv4Addr, TcpListener};
use tray_icon::Icon;

// Only the desktop IPC handler can start dictation. Dropping the pipe stops capture.
pub fn dictate(
    executable: &std::path::Path,
    spanish: bool,
    notify: impl Fn(Value) + Send + 'static,
) -> Result<std::process::ChildStdin> {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    let mut child = Command::new(executable.with_file_name("dictate"))
        .arg(if spanish { "es" } else { "en" })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let pipe = child.stdin.take().unwrap();
    let output = child.stdout.take().unwrap();
    std::thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            if let Ok(event) = serde_json::from_str(&line) {
                notify(event);
            }
        }
        if child.wait().is_ok_and(|status| status.success()) {
            notify(serde_json::json!({"end":true}));
        } else {
            notify(serde_json::json!({"error":"unavailable"}));
        }
    });
    Ok(pipe)
}

// The page is a sibling of the workspace, never a frame with access to its
// initialization script, IPC handler, credential or persistent cookie store.
#[derive(Default)]
pub struct Browser {
    page: Option<(String, wry::WebView)>,
}

impl Browser {
    pub fn update(
        &mut self,
        window: &tao::window::Window,
        request: &Value,
        notify: impl Fn(Value) + 'static,
    ) -> Result<()> {
        use wry::dpi::{LogicalPosition, LogicalSize};
        let id = hermes_ade::host::field(request, "id")?.to_owned();
        if request["close"] == true {
            if self.page.as_ref().is_some_and(|(key, _)| *key == id) {
                self.page = None;
            }
            return Ok(());
        }
        let dimension = |key: &str| request[key].as_f64().unwrap_or_default().clamp(0., 32768.);
        let bounds = wry::Rect {
            position: LogicalPosition::new(dimension("x"), dimension("y")).into(),
            size: LogicalSize::new(dimension("width"), dimension("height")).into(),
        };
        let visible = request["visible"] == true;
        if let Some(url) = request["url"].as_str() {
            let allowed = |url: &str| url.starts_with("https://") || url.starts_with("http://");
            ensure!(allowed(url), "Invalid browser address");
            self.page = None;
            let key = id.clone();
            let view = wry::WebViewBuilder::new()
                .with_incognito(true)
                .with_focused(false)
                .with_bounds(bounds)
                .with_visible(visible)
                .with_navigation_handler(move |url| allowed(&url) || url == "about:blank")
                .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
                .with_on_page_load_handler(move |event, url| {
                    let loading = matches!(event, wry::PageLoadEvent::Started);
                    notify(serde_json::json!({"id":key,"url":url,"loading":loading}));
                })
                .with_url(url)
                .build_as_child(window)?;
            self.page = Some((id, view));
        } else if let Some((key, view)) = &self.page
            && *key == id
        {
            view.set_bounds(bounds)?;
            view.set_visible(visible)?;
        }
        Ok(())
    }
}

pub fn notification_status(
    executable: &std::path::Path,
    action: &str,
    spanish: bool,
) -> Result<String> {
    let bundle = executable
        .ancestors()
        .nth(3)
        .ok_or_else(|| anyhow::anyhow!("Not bundled"))?;
    let mut helper = std::process::Command::new(bundle.join(hermes_ade::ALERTS_HELPER));
    match action {
        "notifications:request" => helper.arg("--request"),
        "notifications:status" => helper.arg("--status"),
        "notifications:test-sound" | "notifications:test-silent" => helper
            .arg("--test")
            .arg(if action == "notifications:test-sound" {
                "sound"
            } else {
                "silent"
            })
            .arg(if spanish { "es" } else { "en" }),
        _ => anyhow::bail!("Unknown notification action"),
    };
    let output = helper.output()?;
    anyhow::ensure!(output.status.success(), "Notification helper unavailable");
    Ok(String::from_utf8(output.stdout)?.trim().to_owned())
}

pub fn icon([waiting, done, _]: [usize; 3]) -> Result<Icon> {
    let pixels = icon_pixels(waiting > 0, done > 0);
    Ok(Icon::from_rgba(pixels, 36, 36)?)
}

fn icon_pixels(waiting: bool, done: bool) -> Vec<u8> {
    let dot = if waiting {
        [246, 157, 28, 255]
    } else if done {
        [32, 192, 112, 255]
    } else {
        [0; 4]
    };
    let mut pixels = Vec::with_capacity(36 * 36 * 4);
    for y in 0..36_i32 {
        for x in 0..36_i32 {
            let edge = x.min(35 - x);
            let wing = (edge < 16 && y >= 5 + edge / 3 && y < 11 + edge / 3)
                || ((3..10).contains(&edge) && (14..19).contains(&y))
                || ((6..10).contains(&edge) && (21..25).contains(&y));
            let stem = (11..16).contains(&edge) && (10..30).contains(&y);
            let bridge = edge >= 16 && (16..21).contains(&y);
            let radius = (x - 30).pow(2) + (y - 29).pow(2);
            pixels.extend(if radius <= 18 {
                dot
            } else if (wing || stem || bridge) && (radius >= 49 || !(waiting || done)) {
                [255; 4]
            } else {
                [0; 4]
            });
        }
    }
    pixels
}

#[test]
fn only_the_status_dot_has_color() {
    for (waiting, done, dot) in [
        (false, false, [0; 4]),
        (false, true, [32, 192, 112, 255]),
        (true, false, [246, 157, 28, 255]),
        (true, true, [246, 157, 28, 255]),
    ] {
        let pixels = icon_pixels(waiting, done);
        for (i, pixel) in pixels.chunks_exact(4).enumerate() {
            let (x, y) = (i as i32 % 36, i as i32 / 36);
            if (x - 30).pow(2) + (y - 29).pow(2) <= 18 {
                assert_eq!(pixel, dot);
            } else if pixel[3] != 0 {
                assert_eq!(pixel, [255; 4]);
            }
        }
    }
}

#[derive(Clone)]
struct Bridge {
    origin: String,
    service: String,
    client: ureq::Agent,
}

fn desktop_origin(bridge: &Bridge, headers: &HeaderMap) -> bool {
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    };
    header("host") == &bridge.origin[7..]
        && header("origin") == bridge.origin
        && header("authorization").starts_with("Bearer ")
}

// Operations resolve their host from a saved installation, project or chat.
async fn desktop_action(
    State(bridge): State<Bridge>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    axum::Json(q): axum::Json<Value>,
) -> Response {
    if !desktop_origin(&bridge, &headers)
        || !super::endpoint().is_ok_and(|e| {
            e["key"]
                .as_str()
                .is_some_and(|key| headers["authorization"] == format!("Bearer {key}"))
        })
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    // Show the detected address even when a previous service owns live terminals.
    if uri.path() == "/web-status" {
        let info = tokio::task::spawn_blocking(move || {
            hermes_ade::host::run(
                "",
                &serde_json::json!({"op":"tailnet","origin":bridge.service}),
            )
        })
        .await;
        return match info {
            Ok(Ok(info)) => ([("cache-control", "no-store")], axum::Json(info)).into_response(),
            _ => StatusCode::BAD_GATEWAY.into_response(),
        };
    }
    let command = uri.path() == "/command";
    let worktrees = uri.path() == "/worktrees";
    let result = tokio::task::spawn_blocking(move || -> Result<Value> {
        if uri.path() == "/profile-settings"
            && matches!(q["action"].as_str(), Some("poll" | "stop"))
        {
            return hermes_ade::profiles::manage(&Value::Null, &q);
        }
        let state: Value =
            serde_json::from_slice(&std::fs::read(hermes_ade::home()?.join("state.json"))?)?;
        if uri.path() == "/profile-settings" {
            return hermes_ade::profiles::manage(&state, &q);
        }
        if worktrees && q["op"] == "removeWorktree" {
            return hermes_ade::host::remove_worktree(&state, &q);
        }
        if uri.path() == "/git-review" || worktrees {
            let p = &state["projects"][hermes_ade::host::field(&q, "project")?];
            let root = hermes_ade::host::field(p, "root")?;
            let req = if worktrees {
                ensure!(
                    matches!(q["op"].as_str(), Some("branches" | "openWorktree")),
                    "Invalid worktree action"
                );
                let mut req = q;
                req["root"] = root.into();
                req
            } else {
                serde_json::json!({"op":"git","root":root,"review":true})
            };
            return hermes_ade::host::run(p["host"].as_str().unwrap_or(""), &req);
        }
        let id = hermes_ade::host::field(&q, "id")?;
        ensure!(
            id.len() == 48 && id.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid chat"
        );
        let chat = &state["chats"][id];
        let project = &state["projects"][hermes_ade::host::field(chat, "project")?];
        ensure!(project["host"].is_string(), "Project unavailable");
        if uri.path() == "/speak" {
            hermes_ade::profiles::speak(project, chat, &q)
        } else if uri.path() == "/session-usage" {
            hermes_ade::host::session_usage(project, chat, q["detail"] == true)
        } else if uri.path() == "/model-options" {
            hermes_ade::gateway::model_options(project, chat)
        } else if uri.path() == "/session-model" {
            hermes_ade::gateway::switch_model(project, chat, &q)
        } else if uri.path() == "/provider-usage" {
            hermes_ade::gateway::provider_usage(project, chat)
        } else if uri.path() == "/file-references" {
            hermes_ade::host::file_references(project)
        } else if command {
            hermes_ade::gateway::shell_exec(project, chat, &q)
        } else {
            hermes_ade::host::activity(project, chat, &q)
        }
    })
    .await;
    match result {
        Ok(Ok(turns)) => ([("cache-control", "no-store")], axum::Json(turns)).into_response(),
        Ok(Err(e)) if worktrees => (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"error":e.to_string()})),
        )
            .into_response(),
        _ => (
            StatusCode::BAD_GATEWAY,
            axum::Json(serde_json::json!({"error":"Gateway unavailable or request refused"})),
        )
            .into_response(),
    }
}

// Never mint credentials here. Only the top-level WebView gets a key, and the
// daemon still authenticates each request. Never follow a redirect with it.
async fn forward(State(bridge): State<Bridge>, headers: HeaderMap, body: Bytes) -> Response {
    if !desktop_origin(&bridge, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let result = tokio::task::spawn_blocking(move || -> Result<_> {
        let mut response = bridge
            .client
            .post(format!("{}/v1", bridge.service))
            .header("origin", bridge.service)
            .header("authorization", &headers["authorization"])
            .header("content-type", "application/json")
            .send(body.as_ref())?;
        Ok((
            response.status(),
            [("content-type", "application/json")],
            response
                .body_mut()
                .with_config()
                .limit(128 * 1024 * 1024)
                .read_to_vec()?,
        ))
    })
    .await;
    match result {
        Ok(Ok(reply)) => reply.into_response(),
        _ => (
            StatusCode::BAD_GATEWAY,
            axum::Json(serde_json::json!({"error":"Service unavailable"})),
        )
            .into_response(),
    }
}

pub fn serve(port: u16) -> Result<String> {
    let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    socket.set_nonblocking(true)?;
    let origin = format!("http://{}", socket.local_addr()?);
    let bridge = Bridge {
        origin: origin.clone(),
        service: format!("http://127.0.0.1:{port}"),
        client: ureq::Agent::config_builder()
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .build()
            .into(),
    };
    let router = hermes_ade::ui()
        .route("/v1", post(forward))
        .route("/activity", post(desktop_action))
        .route("/profile-settings", post(desktop_action))
        .route("/git-review", post(desktop_action))
        .route("/worktrees", post(desktop_action))
        .route("/speak", post(desktop_action))
        .route("/session-usage", post(desktop_action))
        .route("/provider-usage", post(desktop_action))
        .route("/model-options", post(desktop_action))
        .route("/session-model", post(desktop_action))
        .route("/file-references", post(desktop_action))
        .route("/command", post(desktop_action))
        .route("/web-status", post(desktop_action))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .with_state(bridge);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    std::thread::spawn(move || {
        runtime.block_on(async move {
            let socket = tokio::net::TcpListener::from_std(socket)?;
            axum::serve(socket, router).await
        })
    });
    Ok(format!("{origin}/"))
}

#[test]
fn desktop_owns_assets_and_forwards_only_same_origin_requests() -> Result<()> {
    use std::io::{BufRead, BufReader, Write};
    let daemon = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let service = daemon.local_addr()?;
    let url = serve(service.port())?;
    let client: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .timeout_global(Some(std::time::Duration::from_secs(5)))
        .http_status_as_error(false)
        .build()
        .into();
    let assets = client
        .get(format!("{url}app.js"))
        .call()?
        .body_mut()
        .read_to_vec()?;
    assert_eq!(assets, include_bytes!("../dist/app.js").as_slice());
    let post = |origin: &str| {
        client
            .post(format!("{url}v1"))
            .header("origin", origin)
            .header("authorization", "Bearer test")
            .send("{}")
    };
    assert_eq!(post("https://other.invalid")?.status(), 401);
    assert_eq!(
        client
            .post(format!("{url}activity"))
            .header("origin", url.trim_end_matches('/'))
            .header("authorization", "Bearer invalid")
            .send_json(serde_json::json!({"id":"0".repeat(48)}))?
            .status(),
        401
    );
    let worker = std::thread::spawn(move || {
        let (mut stream, _) = daemon.accept().unwrap();
        let lines: Vec<_> = BufReader::new(&stream)
            .lines()
            .map_while(Result::ok)
            .take_while(|line| !line.is_empty())
            .collect();
        assert_eq!(lines[0], "POST /v1 HTTP/1.1");
        assert!(
            lines
                .iter()
                .any(|line| line.eq_ignore_ascii_case(&format!("origin: http://{service}")))
        );
        assert!(
            lines
                .iter()
                .any(|line| line.eq_ignore_ascii_case("authorization: Bearer test"))
        );
        stream
            .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\n\r\n{}")
            .unwrap();
    });
    assert_eq!(post(url.trim_end_matches('/'))?.status(), 400);
    worker.join().unwrap();
    Ok(())
}
