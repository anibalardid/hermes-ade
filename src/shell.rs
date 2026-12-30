use super::{
    Shared,
    host::{field, quote, ssh},
    id,
};
use anyhow::{Context, Result, ensure};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

#[derive(Default)]
struct Output {
    start: u64,
    restored: u64,
    bytes: Vec<u8>,
    exited: bool,
    saved: u64,
}

// Keep a bounded tail per pane, separate from the layout so terminal traffic
// never changes its revision. This also covers background tabs without a UI.
pub fn snapshots(app: &Shared) -> Result<()> {
    let dir = app.file.with_file_name("panes");
    fs::create_dir_all(&dir)?;
    let app = Arc::downgrade(app);
    thread::spawn(move || {
        while let Some(app) = app.upgrade() {
            thread::sleep(Duration::from_secs(1));
            let panes: Vec<_> = app
                .shells
                .lock()
                .unwrap()
                .iter()
                .map(|(key, shell)| (key.clone(), shell.output.clone()))
                .collect();
            for (key, output) in panes {
                let log = output.lock().unwrap();
                let end = log.start + log.bytes.len() as u64;
                if log.saved == end {
                    continue;
                }
                let bytes = log.bytes[log.bytes.len().saturating_sub(64 * 1024)..].to_vec();
                drop(log);
                let path = dir.join(&key);
                let tmp = path.with_extension("new");
                if fs::write(&tmp, bytes).is_err() {
                    continue;
                }
                let shells = app.shells.lock().unwrap();
                if shells.contains_key(&key) && fs::rename(&tmp, path).is_ok() {
                    output.lock().unwrap().saved = end;
                } else {
                    let _ = fs::remove_file(tmp);
                }
            }
        }
    });
    Ok(())
}

fn snapshot_path(file: &Path, key: &str) -> Result<std::path::PathBuf> {
    ensure!(
        key.len() == 48 && key.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid pane"
    );
    Ok(file.with_file_name("panes").join(key))
}

pub struct Shell {
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    writer: Box<dyn Write + Send>,
    output: Arc<Mutex<Output>>,
}

fn size(q: &Value) -> PtySize {
    PtySize {
        rows: q["rows"].as_u64().unwrap_or(24).clamp(2, 500) as u16,
        cols: q["cols"].as_u64().unwrap_or(80).clamp(2, 1000) as u16,
        ..Default::default()
    }
}

fn start(p: &Value, q: &Value, mut history: Vec<u8>) -> Result<Shell> {
    let pair = native_pty_system().openpty(size(q))?;
    let root = field(p, "root")?;
    let host = p["host"].as_str().unwrap();
    let mut cmd = if host.is_empty() {
        let mut cmd = CommandBuilder::new(std::env::var("SHELL").unwrap_or("/bin/zsh".into()));
        cmd.cwd(root);
        cmd.arg("-il");
        cmd
    } else {
        let args = ssh(host, true)?;
        let mut cmd = CommandBuilder::new("ssh");
        cmd.args(&args[1..]);
        cmd.arg(format!(
            "cd {} && exec \"${{SHELL:-/bin/sh}}\" -il",
            quote(root)
        ));
        cmd
    };
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if std::env::var("LANG").unwrap_or_default().is_empty() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    let mut reader = pair.master.try_clone_reader()?;
    let writer = pair.master.take_writer()?;
    let child = pair.slave.spawn_command(cmd)?;
    // Restore display bytes only. Never send saved commands to the new PTY.
    if !history.is_empty() {
        history.extend_from_slice(b"\x1b[0m\r\n--------------------\r\n");
    }
    let output = Arc::new(Mutex::new(Output {
        restored: history.len() as u64,
        bytes: history,
        ..Output::default()
    }));
    let dest = output.clone();
    thread::spawn(move || {
        let mut buf = [0; 16384];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            let mut log = dest.lock().unwrap();
            log.bytes.extend_from_slice(&buf[..n]);
            if log.bytes.len() > 1024 * 1024 {
                log.bytes.drain(..262144);
                log.start += 262144;
            }
        }
        dest.lock().unwrap().exited = true;
    });
    Ok(Shell {
        master: pair.master,
        child,
        writer,
        output,
    })
}

pub fn request(app: &Shared, q: &Value) -> Result<Value> {
    if q["op"] == "shell" {
        let shell = start(&app.project(q)?, q, Vec::new())?;
        let key = id();
        app.shells.lock().unwrap().insert(key.clone(), shell);
        return Ok(json!(key));
    }
    let key = field(q, "id")?;
    if q["op"] == "restartShell" {
        let project = app.project(q)?;
        let path = snapshot_path(&app.file, key)?;
        let mut shells = app.shells.lock().unwrap();
        ensure!(!shells.contains_key(key), "Shell is still running");
        let history = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(err) => return Err(err.into()),
        };
        shells.insert(key.to_owned(), start(&project, q, history)?);
        return Ok(Value::Null);
    }
    let mut shells = app.shells.lock().unwrap();
    if q["op"] == "stop" {
        let _ = fs::remove_file(snapshot_path(&app.file, key)?);
    }
    if q["op"] == "poll"
        && !shells.contains_key(key)
        && let Ok(bytes) = fs::read(snapshot_path(&app.file, key)?)
    {
        return Ok(json!({"bytes":bytes, "snapshot":true}));
    }
    let shell = shells.get_mut(key).context("Terminal disconnected")?;
    match field(q, "op")? {
        "input" => {
            let s = q["text"].as_str().context("Invalid input")?;
            ensure!(s.len() <= 65536, "Input too large");
            shell.writer.write_all(s.as_bytes())?;
        }
        "resize" => shell.master.resize(size(q))?,
        "poll" => {
            let log = shell.output.lock().unwrap();
            let offset = (q["offset"]
                .as_u64()
                .unwrap_or_default()
                .saturating_sub(log.start) as usize)
                .min(log.bytes.len());
            let history = log.restored.saturating_sub(log.start) as usize;
            let replay = offset < history;
            let limit = if replay { history } else { log.bytes.len() };
            let end = (offset + 32768).min(limit);
            let exited = log.exited && end == log.bytes.len() && shell.child.try_wait()?.is_some();
            return Ok(
                json!({"bytes":&log.bytes[offset..end],"next":log.start+end as u64,"exited":exited,"replay":replay}),
            );
        }
        "stop" => {
            let mut old = shells.remove(key).unwrap();
            thread::spawn(move || {
                let _ = old.child.kill();
                let _ = old.child.wait();
            });
        }
        _ => unreachable!(),
    }
    Ok(Value::Null)
}
