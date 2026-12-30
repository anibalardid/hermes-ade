#[path = "../agent.rs"]
mod agent;
#[path = "../shell.rs"]
mod shell;

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use hermes_ade::{VERSION, gateway, host, id};
use host::field;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn persist(path: &Path, value: &Value) -> Result<()> {
    let tmp = path.with_extension("new");
    let mut file = fs::File::create(&tmp)?;
    serde_json::to_writer(&mut file, value)?;
    file.flush()?;
    file.sync_all()?;
    fs::rename(tmp, path)?;
    Ok(())
}

struct App {
    file: PathBuf,
    key: String,
    origin: String,
    mobile: Option<String>,
    invite: Mutex<Option<(String, u64)>>,
    data: Mutex<Value>,
    shells: Mutex<HashMap<String, shell::Shell>>,
    agents: Mutex<HashMap<String, agent::Agent>>,
    shutdown: RwLock<Option<tokio::sync::oneshot::Sender<()>>>,
}
type Shared = Arc<App>;

impl App {
    fn mobile_url<'a>(&'a self, data: &'a Value) -> Option<&'a str> {
        self.mobile.as_deref().or_else(|| data["mobile"].as_str())
    }

    fn tailnet(&self) -> Result<Value> {
        let mut info = host::run("", &json!({"op":"tailnet","origin":self.origin}))?;
        info["managed"] = json!(self.mobile.is_some());
        Ok(info)
    }

    fn change(&self, f: impl FnOnce(&mut Value) -> Result<Value>) -> Result<Value> {
        let mut data = self.data.lock().unwrap();
        let mut next = data.clone();
        let result = f(&mut next)?;
        next["seq"] = json!(data["seq"].as_u64().unwrap_or_default() + 1);
        persist(&self.file, &next)?;
        *data = next;
        Ok(result)
    }

    fn project(&self, q: &Value) -> Result<Value> {
        let key = field(q, "project")?;
        let project = self.data.lock().unwrap()["projects"][key].clone();
        ensure!(project.is_object(), "Unknown project");
        Ok(project)
    }

    fn add(&self, q: &Value) -> Result<Value> {
        let parent = q["parent"].as_str().unwrap_or_default();
        let mut p = if parent.is_empty() {
            let installation = host::profiles(q)?;
            json!({"host":q["host"].as_str().unwrap_or(""),"exe":installation["exe"],
                "profiles":installation["profiles"],"group":field(q,"group")?.trim()})
        } else {
            let base = self.project(&json!({"project":parent}))?;
            ensure!(base["parent"] == "", "Choose a top-level project");
            base
        };
        let profile = field(q, "profile")?;
        ensure!(
            p["profiles"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s == profile),
            "Unknown profile"
        );
        let name = field(q, "name")?;
        let req = if q["branch"].as_str().is_some_and(|s| !s.is_empty()) {
            ensure!(!parent.is_empty(), "Missing parent project");
            json!({"op":"worktree","root":p["root"],"branch":field(q,"branch")?,"dest":field(q,"root")?})
        } else {
            json!({"op":"directory","root":field(q,"root")?})
        };
        p["root"] = host::run(p["host"].as_str().unwrap(), &req)?;
        p["name"] = json!(name);
        p["profile"] = json!(profile);
        p["parent"] = json!(parent);
        if !parent.is_empty() {
            p["worktree"] = json!(req["op"] == "worktree" || q["worktree"] == true);
        }
        let key = id();
        p["id"] = json!(key);
        self.change(|d| {
            if !parent.is_empty() {
                p["group"] = d["projects"][parent]["group"].clone();
            }
            ensure!(
                !d["projects"]
                    .as_object()
                    .unwrap()
                    .values()
                    .any(|v| v["host"] == p["host"]
                        && v["exe"] == p["exe"]
                        && v["root"] == p["root"]),
                "Project already exists"
            );
            d["projects"][&key] = p.clone();
            Ok(p)
        })
    }

    fn rpc(self: &Shared, q: Value, desktop: bool) -> Result<Value> {
        let op = field(&q, "op")?;
        match op {
            "state" => {
                let d = self.data.lock().unwrap();
                let path = self.file.with_file_name("focus");
                let focus = if desktop && path.try_exists()? {
                    let key = fs::read_to_string(&path)?;
                    fs::remove_file(path)?;
                    Some(key)
                } else {
                    None
                };
                if d["seq"] == q["seq"] && focus.is_none() {
                    return Ok(Value::Null);
                }
                let devices: Vec<_> = d["devices"].as_object().unwrap().values().collect();
                Ok(
                    json!({"version":VERSION,"webApp":true,"seq":d["seq"],"projects":d["projects"],"layout":d["layout"],"revision":d["revision"],
                    "chats":d["chats"],"liveModels":true,"promptQueue":true,"fileSearch":true,"toolReport":true,"projectBranches":true,"chatTools":true,"desktop":desktop,"mobile":self.mobile_url(&d),"devices":devices,"focus":focus}),
                )
            }
            "layout" => self.change(|d| {
                ensure!(
                    d["revision"] == q["revision"],
                    "Workspace changed on another device. Reload and retry."
                );
                ensure!(q["layout"].is_object(), "Invalid workspace");
                d["layout"] = q["layout"].clone();
                d["revision"] = json!(d["revision"].as_u64().unwrap() + 1);
                Ok(d["revision"].clone())
            }),
            "tailnet" if desktop => self.tailnet(),
            "mobileAccess" if desktop && self.mobile.is_none() => {
                ensure!(q["confirmed"] == true, "Confirm access change");
                let mut legacy = None;
                if !q["url"].is_null() {
                    let url = field(&q, "url")?;
                    ensure!(valid_origin(url), "Invalid private URL");
                    let info = if q["setupServe"] == true {
                        host::run(
                            "",
                            &json!({"op":"setupServe","origin":self.origin,"url":url}),
                        )?
                    } else {
                        self.tailnet()?
                    };
                    ensure!(
                        info["serve"] == "ready" && info["url"] == url,
                        "Check Tailscale Serve and refresh"
                    );
                    if url.ends_with(":8443") {
                        legacy = info["legacyUrl"].as_str().map(str::to_owned);
                    }
                }
                let mut invite = self.invite.lock().unwrap();
                *invite = None;
                self.change(|d| {
                    // Keep existing browser credentials bound to their original
                    // port only when both private routes point to this service.
                    if let Some(old) = legacy.filter(|old| d["mobile"] == *old) {
                        for device in d["devices"].as_object_mut().unwrap().values_mut() {
                            device["origin"] = json!(old);
                        }
                    } else {
                        d["devices"] = json!({});
                    }
                    d["mobile"] = q["url"].clone();
                    Ok(Value::Null)
                })
            }
            "invite" if desktop => {
                let url = {
                    let data = self.data.lock().unwrap();
                    self.mobile_url(&data)
                        .context("Mobile access is off")?
                        .to_owned()
                };
                let info = self.tailnet()?;
                ensure!(
                    info["serve"] == "ready" && info["url"] == url,
                    "Check Tailscale Serve and refresh"
                );
                let mut invite = self.invite.lock().unwrap();
                let d = self.data.lock().unwrap();
                ensure!(self.mobile_url(&d) == Some(url.as_str()), "Access changed");
                let key = id();
                *invite = Some((key.clone(), now() + 120000));
                Ok(json!(key))
            }
            "revoke" if desktop => self.change(|d| {
                let target = field(&q, "id")?;
                d["devices"]
                    .as_object_mut()
                    .unwrap()
                    .retain(|_, v| v["id"] != target);
                Ok(Value::Null)
            }),
            "profiles" => host::profiles(&q),
            "profileSettings" if desktop => {
                let d = self.data.lock().unwrap();
                let scope = json!({"projects":d["projects"],"layout":{"installations":d["layout"]["installations"]}});
                drop(d);
                hermes_ade::profiles::manage(&scope, &q)
            }
            "validate" | "directories" if desktop => {
                host::run(q["host"].as_str().unwrap_or(""), &q)
            }
            "add" => self.add(&q),
            "renameGroup" => self.change(|d| {
                let from = field(&q, "group")?;
                let name = field(&q, "name")?.trim();
                let projects = d["projects"].as_object_mut().unwrap();
                ensure!(
                    projects.values().any(|p| p["group"] == from),
                    "Unknown group"
                );
                ensure!(
                    from == name || !projects.values().any(|p| p["group"] == name),
                    "Group already exists"
                );
                for p in projects.values_mut().filter(|p| p["group"] == from) {
                    p["group"] = json!(name);
                }
                Ok(Value::Null)
            }),
            "projectSettings" => {
                let p = self.project(&q)?;
                let installation = host::profiles(&p)?;
                let profile = field(&q, "profile")?;
                ensure!(
                    installation["profiles"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|v| v == profile),
                    "Unknown profile"
                );
                self.change(|d| {
                    for v in d["projects"].as_object_mut().unwrap().values_mut() {
                        if v["host"] == p["host"] && v["exe"] == p["exe"] {
                            v["profiles"] = installation["profiles"].clone();
                        }
                        if v["id"] == p["id"] {
                            v["name"] = json!(field(&q, "name")?);
                            v["profile"] = json!(profile);
                        }
                        if p["parent"] == "" && (v["id"] == p["id"] || v["parent"] == p["id"]) {
                            v["group"] = json!(field(&q, "group")?.trim());
                        }
                    }
                    Ok(Value::Null)
                })
            }
            "removeWorktree" if desktop => {
                let state = self.data.lock().unwrap().clone();
                host::remove_worktree(&state, &q)
            }
            "files" | "read" | "write" | "git" | "branch" | "branches" | "openWorktree"
            | "stage" | "diff" | "unstage" | "discard" | "commit" | "push" => {
                let p = self.project(&q)?;
                let mut req = q.clone();
                req["root"] = p["root"].clone();
                host::run(p["host"].as_str().unwrap(), &req)
            }
            "shell" | "restartShell" | "poll" | "input" | "resize" | "stop" => {
                shell::request(self, &q)
            }
            "runCommand" | "proxyActivity" | "fileReferences" | "sessionUsage"
            | "providerUsage" | "modelOptions" | "speak" => {
                let chat = self.data.lock().unwrap()["chats"][field(&q, "id")?].clone();
                let project = self.project(&chat)?;
                if op == "speak" {
                    hermes_ade::profiles::speak(&project, &chat, &q)
                } else if op == "sessionUsage" {
                    host::session_usage(&project, &chat, q["detail"] == true)
                } else if op == "modelOptions" {
                    gateway::model_options(&project, &chat)
                } else if op == "providerUsage" {
                    gateway::provider_usage(&project, &chat)
                } else if op == "fileReferences" {
                    host::file_references(&project)
                } else if op == "runCommand" {
                    gateway::shell_exec(&project, &chat, &q)
                } else {
                    host::activity(&project, &chat, &q)
                }
            }
            "chat" | "send" | "enqueue" | "dequeue" | "resumeQueue" | "reply" | "cancel"
            | "history" | "rename" | "archive" | "configure" | "retry" | "permission"
            | "quotas" | "toolReport" => agent::request(self, &q, desktop),
            _ => bail!("Action unavailable"),
        }
    }
}

fn authorize(app: &Shared, h: &HeaderMap, q: &Value) -> Result<Option<bool>> {
    let header = |name: &str| h.get(name).and_then(|s| s.to_str().ok()).unwrap_or("");
    let origin = header("origin");
    let token = header("authorization")
        .strip_prefix("Bearer ")
        .unwrap_or("");
    if origin == app.origin && header("host") == &app.origin[7..] && token == app.key {
        return Ok(Some(true));
    }
    let data = app.data.lock().unwrap();
    let mobile = app.mobile_url(&data).context("Access disabled")?;
    let device = &data["devices"][token];
    ensure!(
        // Serve strips client-supplied identity headers. Public Funnel requests
        // and tagged nodes have no signed-in user and must not reach this API.
        valid_origin(origin) && !header("tailscale-user-login").trim().is_empty(),
        "Unauthorized"
    );
    if q["op"] == "pair" {
        ensure!(origin == mobile, "Unauthorized");
        return Ok(None);
    }
    let allowed = match device["origin"].as_str() {
        Some(old) => origin == old && mobile.strip_suffix(":8443") == Some(old),
        None => origin == mobile,
    };
    ensure!(device.is_object() && allowed, "Unauthorized");
    Ok(Some(false))
}

async fn api(
    State(app): State<Shared>,
    h: HeaderMap,
    Json(q): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let Ok(auth) = authorize(&app, &h, &q) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"Unauthorized"})),
        );
    };
    let result = tokio::task::spawn_blocking(move || -> Result<Value> {
        if auth == Some(true) && q["op"] == "shutdown" {
            // No new work may start between checking for jobs and stopping.
            let mut shutdown = app.shutdown.write().unwrap();
            let busy = !app.shells.lock().unwrap().is_empty()
                || app.data.lock().unwrap()["chats"]
                    .as_object()
                    .unwrap()
                    .values()
                    .any(|c| {
                        c["state"] == "working"
                            || c["pending"].as_array().is_some_and(|a| !a.is_empty())
                    });
            if busy && q["confirmed"] != true {
                return Ok(json!({"busy":true}));
            }
            let tx = shutdown.take().context("Service already stopping")?;
            let _ = tx.send(());
            return Ok(json!({"busy":false}));
        }
        let running = app.shutdown.read().unwrap();
        ensure!(running.is_some(), "Service stopping");
        if let Some(desktop) = auth {
            return app.rpc(q, desktop);
        }
        let name = field(&q, "name")?;
        let mut invite = app.invite.lock().unwrap();
        ensure!(
            invite
                .as_ref()
                .is_some_and(|(key, expiry)| q["code"] == *key && now() < *expiry),
            "Invalid or expired invitation"
        );
        *invite = None;
        let key = id();
        app.change(|d| {
            d["devices"][&key] = json!({"id":id(),"name":name,"created":now()});
            Ok(json!(key))
        })
    })
    .await;
    match result {
        Ok(Ok(v)) => (StatusCode::OK, Json(v)),
        Ok(Err(e)) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":format!("{e:#}")})),
        ),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error":"Worker stopped"})),
        ),
    }
}

fn valid_origin(url: &str) -> bool {
    url.strip_prefix("https://").is_some_and(|s| {
        let s = s.strip_suffix(":8443").unwrap_or(s);
        s.ends_with(".ts.net")
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    let dir = hermes_ade::home()?;
    let lock = fs::File::create(dir.join("service.lock"))?;
    lock.try_lock().context("Service already running")?;
    let port = hermes_ade::port()?;
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let file = dir.join("state.json");
    let mut data = if file.try_exists()? {
        serde_json::from_slice(&fs::read(&file)?)?
    } else {
        json!({"version":VERSION,"seq":0,"revision":0,"layout":{},"projects":{},"chats":{},"devices":{}})
    };
    ensure!(
        data["version"] == VERSION
            && ["layout", "projects", "chats", "devices"]
                .iter()
                .all(|k| data[*k].is_object())
            && data["revision"].is_u64(),
        "Unsupported workspace state"
    );
    for chat in data["chats"].as_object_mut().unwrap().values_mut() {
        if chat["state"] == "working" || chat["state"] == "attention" {
            chat["state"] = json!("attention");
            chat["error"] = json!("Service interrupted");
            chat["pending"] = json!([]);
        }
        chat["connected"] = json!(false);
        if chat["outbox"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
        {
            chat["queuePaused"] = json!(true);
        }
        chat["queued"] = json!({});
    }
    data["seq"] = json!(now());
    persist(&file, &data)?;
    let origin = format!("http://127.0.0.1:{port}");
    let mobile = std::env::var("ADE_TAILNET_URL").ok();
    if let Some(url) = mobile.as_deref().or_else(|| data["mobile"].as_str()) {
        ensure!(valid_origin(url), "Expected https://machine.tailnet.ts.net");
    }
    let key = id();
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let app = Arc::new(App {
        file,
        key: key.clone(),
        origin: origin.clone(),
        mobile,
        invite: Mutex::new(None),
        data: Mutex::new(data),
        shells: Default::default(),
        agents: Default::default(),
        shutdown: RwLock::new(Some(stop)),
    });
    shell::snapshots(&app)?;
    let router = hermes_ade::ui()
        .route("/v1", post(api))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .with_state(app);
    persist(
        &dir.join("endpoint.json"),
        &json!({"origin":origin,"key":key,"version":VERSION,"pid":std::process::id(),"build":hermes_ade::service_build()?}),
    )?;
    eprintln!("Hermes ADE v{VERSION} listening on {origin}");
    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = stopped.await;
        })
        .await?;
    fs::remove_file(dir.join("endpoint.json"))?;
    Ok(())
}
