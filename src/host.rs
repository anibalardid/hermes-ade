use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::process::{Command, Stdio};

pub fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    let s = v[k].as_str().unwrap_or_default();
    ensure!(
        !s.trim().is_empty() && s.len() <= 4096 && !s.contains('\0'),
        "Invalid {k}"
    );
    Ok(s)
}

pub fn ssh(host: &str, tty: bool) -> Result<Vec<String>> {
    ensure!(
        !host.starts_with('-')
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".@_-:".contains(&b)),
        "Use an SSH alias or user@host"
    );
    Ok([
        "ssh",
        if tty { "-tt" } else { "-T" },
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oConnectTimeout=10",
        "-oServerAliveInterval=15",
        "-oServerAliveCountMax=3",
        "-oClearAllForwardings=yes",
        "-oForwardAgent=no",
        "--",
        host,
    ]
    .map(String::from)
    .to_vec())
}

pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}
const PATH: &str = "export PATH=\"$PATH:$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin\"; ";

pub fn command(host: &str, cwd: &str, args: &[&str]) -> Result<Command> {
    let mut cmd;
    if host.is_empty() {
        cmd = Command::new(args[0]);
        cmd.args(&args[1..])
            .current_dir(cwd)
            .env("PATH", crate::path())
            .env_remove("HERMES_YOLO_MODE");
    } else {
        let argv = ssh(host, false)?;
        let line = args.iter().map(|s| quote(s)).collect::<Vec<_>>().join(" ");
        cmd = Command::new("ssh");
        cmd.args(&argv[1..]).arg(format!(
            "{PATH}unset HERMES_YOLO_MODE; cd {} && exec {line}",
            quote(cwd)
        ));
    }
    Ok(cmd)
}

pub fn run(host: &str, request: &Value) -> Result<Value> {
    python(host, include_str!("host.py"), request)
}

pub fn remove_worktree(state: &Value, q: &Value) -> Result<Value> {
    let parent = field(q, "project")?;
    let project = &state["projects"][parent];
    ensure!(
        q["confirmed"] == true && project["parent"] == "",
        "Confirm removal from the project"
    );
    let path = std::path::Path::new(field(q, "worktree")?);
    for other in state["projects"].as_object().unwrap().values() {
        if other["host"] != project["host"] {
            continue;
        }
        let root = std::path::Path::new(field(other, "root")?);
        if !root.starts_with(path) {
            continue;
        }
        ensure!(
            root == path && other["parent"] == parent,
            "Cannot remove a project directory"
        );
        let id = field(other, "id")?;
        let space = &state["layout"]["spaces"][id];
        for tab in ["tabs", "closed"]
            .into_iter()
            .flat_map(|k| space[k].as_array().into_iter().flatten())
        {
            ensure!(
                tab["type"] != "file" || tab["draft"] == tab["original"],
                "Save file drafts first"
            );
        }
        ensure!(
            !space["tabs"]
                .as_array()
                .is_some_and(|tabs| tabs.iter().any(|t| t["type"] == "terminal")),
            "Close the worktree's terminals first"
        );
        for chat in state["chats"]
            .as_object()
            .unwrap()
            .values()
            .filter(|c| c["project"] == id)
        {
            ensure!(
                chat["state"] != "working"
                    && chat["connected"] != true
                    && !["pending", "outbox"]
                        .iter()
                        .any(|k| chat[*k].as_array().is_some_and(|a| !a.is_empty())),
                "Worktree has connected agents, pending requests or queued messages"
            );
        }
    }
    let mut request = q.clone();
    request["root"] = field(project, "root")?.into();
    run(project["host"].as_str().unwrap_or(""), &request)
}

pub fn file_references(project: &Value) -> Result<Value> {
    run(
        project["host"].as_str().unwrap_or(""),
        &json!({"op":"fileReferences","root":field(project,"root")?}),
    )
}

pub fn session_usage(project: &Value, chat: &Value, detail: bool) -> Result<Value> {
    let mut data = python(
        project["host"].as_str().unwrap_or(""),
        include_str!("proxy_activity.py"),
        &json!({"usage":true,"detail":detail,"root":field(project,"root")?,
                "profile":field(chat,"profile")?,"sid":field(chat,"sid")?}),
    )
    .map_err(|_| anyhow::anyhow!("Usage unavailable"))?;
    if let Some(providers) = data["providers"].as_array() {
        data["providers"] = crate::gateway::inventory(providers);
    }
    Ok(data)
}

pub(crate) fn python(host: &str, script: &str, request: &Value) -> Result<Value> {
    let mut child = command(host, "/", &["python3", "-I", "-c", script])?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let written = serde_json::to_writer(child.stdin.take().unwrap(), request);
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
            .chars()
            .take(1400)
            .collect::<String>()
    );
    written?;
    Ok(serde_json::from_slice(&output.stdout)?)
}

// ACP starts in this directory, but a forwarding gateway may only pass the
// text to its remote model. Keep the exact suffix for replay and history.
pub fn project_context(project: &Value) -> String {
    format!(
        "\n\n[Hermes ADE] Project directory on the project host: {}. Use this as the project root. If inaccessible, say so instead of assuming a different checkout.",
        project["root"]
    )
}

// Only send matching data for this chat to its own project host. Credentials
// and the SQLite database stay on the machine running Hermes.
pub fn activity(project: &Value, chat: &Value, request: &Value) -> Result<Value> {
    let turn = request["turn"].as_u64();
    let messages: Vec<_> = chat["messages"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("No history"))?
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let selected =
                turn.is_none_or(|n| i as u64 == n || (i as u64).checked_sub(1) == Some(n));
            if selected && matches!(m["role"].as_str(), Some("user" | "assistant")) {
                json!({"role":m["role"],"time":m["time"],"content":m["content"]})
            } else {
                json!({"role":"skip"})
            }
        })
        .collect();
    let live = chat["connected"] == true
        && chat["state"] == "working"
        && chat["phase"] == "waiting"
        && turn.is_some_and(|i| i as usize == messages.len().saturating_sub(1))
        && messages.last().is_some_and(|m| m["role"] == "user");
    let live_details = live
        && request["liveTime"].is_u64()
        && request["liveTime"] == messages.last().unwrap()["time"];
    python(
        project["host"].as_str().unwrap_or(""),
        include_str!("proxy_activity.py"),
        &json!({"messages":messages,"sid":chat["sid"],"profile":chat["profile"],"turn":turn,
                "live":live,"liveDetails":live_details,"context":project_context(project)}),
    )
}

pub fn profiles(q: &Value) -> Result<Value> {
    let host = q["host"].as_str().unwrap_or("");
    run(
        host,
        &json!({"op":"profiles","exe":q["exe"].as_str().unwrap_or("hermes")}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_ssh_options_and_shell_metacharacters() {
        assert!(ssh("-oProxyCommand=bad", false).is_err());
        assert!(ssh("a;bad", true).is_err());
        assert_eq!(
            ssh("user@host", false).unwrap().last().unwrap(),
            "user@host"
        );
    }
    #[test]
    fn quoted_paths_are_single_arguments() {
        let path = "/tmp/User's $HOME; (test)";
        let output = Command::new("/bin/sh")
            .args(["-c", &format!("printf %s {}", quote(path))])
            .output()
            .unwrap();
        assert_eq!(output.stdout, path.as_bytes());
    }
}
