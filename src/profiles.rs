use crate::host::{field, python, quote, ssh};
use anyhow::{Result, ensure};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

fn run(installation: &Value, query: &Value) -> Result<Value> {
    python(
        installation["host"].as_str().unwrap_or(""),
        include_str!("profile_runner.py"),
        &json!({"exe":field(installation,"exe")?, "query":query,
                "adapter":include_str!("profile_settings.py")}),
    )
    .map_err(|_| anyhow::anyhow!("Hermes unavailable"))
}

// Paired devices can request only saved assistant text from their chat's profile.
pub fn speak(project: &Value, chat: &Value, q: &Value) -> Result<Value> {
    let index = q["index"]
        .as_u64()
        .ok_or_else(|| anyhow::anyhow!("Invalid message"))? as usize;
    let messages = chat["messages"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("No history"))?;
    ensure!(
        messages
            .get(index)
            .is_some_and(|m| m["role"] == "assistant" && m["time"] == q["time"]),
        "Reply changed"
    );
    let text = messages[index..]
        .iter()
        .take_while(|m| m["role"] != "user")
        .filter(|m| m["role"] == "assistant")
        .filter_map(|m| m["content"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    run(
        project,
        &json!({"action":"speak","profile":chat["profile"],"text":text}),
    )
}

// Desktop only. Never take an executable or SSH destination from a request.
pub fn manage(state: &Value, q: &Value) -> Result<Value> {
    let action = field(q, "action")?;
    if matches!(action, "poll" | "stop") {
        return auth_io(q);
    }
    let install = if let Some(index) = q["installation"].as_u64() {
        &state["layout"]["installations"][index as usize]
    } else {
        &state["projects"][field(q, "project")?]
    };
    ensure!(
        install.is_object() && install["exe"] == q["exe"] && install["host"] == q["host"],
        "Save the installation first"
    );
    if action == "connect" {
        return start_auth(install, q);
    }
    ensure!(
        matches!(
            action,
            "list" | "read" | "save" | "file" | "create" | "rename" | "remove" | "prefer"
        ),
        "Unknown profile action"
    );
    run(install, q)
}

// A single transient credential prompt, independent of project shells and snapshots.
struct Login {
    id: String,
    child: Box<dyn Child + Send + Sync>,
    _master: Box<dyn MasterPty + Send>,
    input: Box<dyn Write + Send>,
    output: Arc<Mutex<Vec<u8>>>,
}
static LOGIN: Mutex<Option<Login>> = Mutex::new(None);

impl Drop for Login {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn start_auth(install: &Value, q: &Value) -> Result<Value> {
    let exe = field(install, "exe")?;
    let profile = field(q, "profile")?;
    let provider = field(q, "provider")?;
    let method = field(q, "method")?;
    for name in [profile, provider] {
        ensure!(
            !name.starts_with('-')
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-:".contains(&b)),
            "Invalid name"
        );
    }
    ensure!(
        matches!(method, "oauth" | "api-key"),
        "Invalid credential type"
    );
    let host = install["host"].as_str().unwrap_or("");
    let mut args = vec!["-p", profile, "auth", "add", provider, "--type", method];
    if q["preferred"] == true {
        args.extend(["--priority", "0"]);
    }
    let mut cmd = if host.is_empty() {
        let mut cmd = CommandBuilder::new(exe);
        cmd.args(args);
        cmd.env("PATH", crate::path());
        cmd.cwd("/");
        cmd
    } else {
        let mut cmd = CommandBuilder::new("ssh");
        cmd.args(&ssh(host, true)?[1..]);
        cmd.arg(format!(
            "exec {} {} --no-browser",
            quote(exe),
            args.into_iter().map(quote).collect::<Vec<_>>().join(" ")
        ));
        cmd
    };
    cmd.env("TERM", "xterm-256color");
    let mut slot = LOGIN.lock().unwrap();
    slot.take();
    let pair = native_pty_system().openpty(PtySize {
        cols: 80,
        rows: 16,
        ..Default::default()
    })?;
    let mut reader = pair.master.try_clone_reader()?;
    let input = pair.master.take_writer()?;
    let child = pair.slave.spawn_command(cmd)?;
    let output = Arc::new(Mutex::new(Vec::new()));
    let id = crate::id();
    *slot = Some(Login {
        id: id.clone(),
        child,
        _master: pair.master,
        input,
        output: output.clone(),
    });
    thread::spawn(move || {
        let mut buf = [0; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            let mut bytes = output.lock().unwrap();
            if bytes.len() > 128 * 1024 {
                break;
            }
            bytes.extend_from_slice(&buf[..n]);
        }
    });
    let reply = json!({"login":id});
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(600));
        let mut slot = LOGIN.lock().unwrap();
        if slot.as_ref().is_some_and(|v| v.id == id) {
            slot.take();
        }
    });
    Ok(reply)
}

fn auth_io(q: &Value) -> Result<Value> {
    let mut slot = LOGIN.lock().unwrap();
    let login = slot
        .as_mut()
        .filter(|v| q["login"] == v.id)
        .ok_or_else(|| anyhow::anyhow!("Login expired"))?;
    if q["action"] == "stop" {
        slot.take();
        return Ok(Value::Null);
    }
    if let Some(input) = q["input"].as_str().filter(|s| !s.is_empty()) {
        ensure!(input.len() <= 16384, "Input too long");
        login.input.write_all(input.as_bytes())?;
    }
    let exit = login.child.try_wait()?;
    let bytes = std::mem::take(&mut *login.output.lock().unwrap());
    if exit.is_some() {
        slot.take();
    }
    Ok(json!({"bytes":bytes,"done":exit.map(|s|s.success())}))
}
