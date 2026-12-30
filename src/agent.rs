use super::{
    Shared, gateway,
    host::{command, field, project_context, session_usage},
    id, now,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver, Sender},
    thread,
    time::Duration,
};

pub struct Agent {
    tx: Sender<Event>,
}
enum Event {
    Client(Value),
    Server(Value),
    Closed,
}
struct Connection {
    child: Child,
    input: ChildStdin,
    rx: Receiver<Event>,
    tx: Sender<Event>,
    serial: u64,
}
impl Drop for Connection {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Connection {
    fn open(project: &Value, profile: &str) -> Result<Self> {
        ensure!(
            project["profiles"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p == profile),
            "Unknown profile"
        );
        let mut child = command(
            project["host"].as_str().unwrap(),
            field(project, "root")?,
            &[field(project, "exe")?, "-p", profile, "acp"],
        )?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        let sender = tx.clone();
        thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    if sender.send(Event::Server(v)).is_err() {
                        break;
                    }
                }
            }
            let _ = sender.send(Event::Closed);
        });
        let mut conn = Self {
            child,
            input,
            rx,
            tx,
            serial: 0,
        };
        let ready = conn.call(
            "initialize",
            json!({"protocolVersion":1,"clientCapabilities":{"elicitation":{"form":{}}},
                "clientInfo":{"name":"Hermes ADE","version":env!("CARGO_PKG_VERSION")}}),
            |_| Ok(()),
        )?;
        ensure!(ready["protocolVersion"] == 1, "Unsupported ACP version");
        Ok(conn)
    }
    fn write(&mut self, value: Value) -> Result<()> {
        writeln!(self.input, "{value}")?;
        self.input.flush()?;
        Ok(())
    }
    fn send(&mut self, method: &str, params: Value) -> Result<u64> {
        self.serial += 1;
        self.write(json!({"jsonrpc":"2.0","id":self.serial,"method":method,"params":params}))?;
        Ok(self.serial)
    }
    fn call(
        &mut self,
        method: &str,
        params: Value,
        mut update: impl FnMut(&Value) -> Result<()>,
    ) -> Result<Value> {
        let held_id = params["sessionId"].clone();
        let serial = self.send(method, params)?;
        let mut requests = Vec::new();
        loop {
            match self.rx.recv_timeout(Duration::from_secs(60))? {
                Event::Server(v) if v.get("method").is_some() => {
                    if method == "session/load" && interactive(&v, &held_id) {
                        requests.push(v)
                    } else if v.get("id").is_some() {
                        self.refuse(&v)?
                    } else if v["method"] == "session/update" && v["params"]["sessionId"] == held_id
                    {
                        update(&v["params"]["update"])?
                    }
                }
                Event::Server(v) if v["id"] == serial => {
                    ensure!(v["error"].is_null(), "{}", v["error"]["message"]);
                    for request in requests {
                        self.tx.send(Event::Server(request))?
                    }
                    return Ok(v["result"].clone());
                }
                Event::Closed => {
                    bail!("Hermes ACP disconnected. Check the installation and SSH connection.")
                }
                _ => {}
            }
        }
    }
    fn refuse(&mut self, v: &Value) -> Result<()> {
        self.write(json!({"jsonrpc":"2.0","id":v["id"],"error":{"code":-32601,"message":"Unsupported client operation"}}))
    }
    fn list(&mut self, cwd: &str) -> Result<Vec<Value>> {
        let mut params = json!({"cwd":cwd});
        let mut out = Vec::new();
        loop {
            let result = self.call("session/list", params.clone(), |_| Ok(()))?;
            let rows = result["sessions"]
                .as_array()
                .context("Hermes cannot list sessions")?;
            out.extend(
                rows.iter()
                    .filter(|v| v["cwd"] == cwd && v["sessionId"].is_string())
                    .cloned(),
            );
            if result["nextCursor"].is_null()
                || result["nextCursor"] == params["cursor"]
                || out.len() >= 1000
            {
                break;
            }
            params["cursor"] = result["nextCursor"].clone();
        }
        Ok(out)
    }
}

fn message(chat: &mut Value, role: &str, content: &str) {
    chat["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"role":role,"content":content,"time":now()}));
}

fn begin_prompt(c: &mut Value, text: &str) {
    if c["title"].is_null() {
        c["title"] = json!(text.chars().take(56).collect::<String>())
    }
    message(c, "user", text);
    c["phase"] = json!("waiting");
    c["updated"] = json!(now());
    c["state"] = json!("working");
    c["error"] = Value::Null;
}

// Hermes reports cumulative counters. A forwarding ACP agent can report zero
// even when the proxy recorded the entire turn.
fn host_counter(data: &Value) -> Option<(String, u64)> {
    if data["proxyUnavailable"] == true {
        return None;
    }
    let row = &data["session"];
    let total = row["input_tokens"]
        .as_u64()?
        .checked_add(row["output_tokens"].as_u64()?)?
        .checked_add(row["cache_read_tokens"].as_u64().unwrap_or(0))?
        .checked_add(row["cache_write_tokens"].as_u64().unwrap_or(0))?;
    Some((
        format!("{}:{}", data["source"], data["sessionId"].as_str()?),
        total,
    ))
}

fn turn_tokens(
    before: Option<&(String, u64)>,
    after: Option<&(String, u64)>,
    fresh: bool,
) -> Option<u64> {
    let (scope, total) = after?;
    let base = match before {
        Some((previous, count)) if previous == scope => *count,
        None if fresh => 0,
        _ => return None,
    };
    total.checked_sub(base).filter(|n| *n > 0)
}

#[test]
fn turn_usage_requires_consecutive_counters_from_the_same_session() {
    let mut data = json!({"source":"proxy","sessionId":"a","session":{
        "input_tokens":10,"output_tokens":20,"reasoning_tokens":5,
        "cache_read_tokens":50,"cache_write_tokens":2}});
    let first = host_counter(&data);
    assert_eq!(turn_tokens(None, first.as_ref(), true), Some(82));
    assert_eq!(turn_tokens(None, first.as_ref(), false), None);
    data["session"]["output_tokens"] = json!(31);
    let second = host_counter(&data);
    assert_eq!(
        turn_tokens(first.as_ref(), second.as_ref(), false),
        Some(11)
    );
    assert_eq!(turn_tokens(second.as_ref(), first.as_ref(), false), None);
    data["sessionId"] = json!("b");
    assert_eq!(
        turn_tokens(first.as_ref(), host_counter(&data).as_ref(), false),
        None
    );
    data["proxyUnavailable"] = json!(true);
    assert!(host_counter(&data).is_none());
}

fn has_queue(c: &Value) -> bool {
    c["outbox"]
        .as_array()
        .is_some_and(|items| !items.is_empty())
}

fn advertised(c: &Value, q: &Value) -> bool {
    c["options"].as_array().is_some_and(|opts| {
        opts.iter().any(|o| {
            o["id"] == q["config"]
                && o["options"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().any(|v| v["value"] == q["value"]))
        })
    })
}

fn ready(c: &Value) -> bool {
    c["connected"] == true
        && c["archived"] != true
        && c["state"] != "working"
        && c["pending"] == json!([])
        && c["queued"] == json!({})
}

// Claim and record the next prompt in the same snapshot as the completed
// turn. Never resume automatically after a disconnect, a stop or a failure.
fn advance(c: &mut Value) -> Option<Value> {
    if !ready(c) || c["queuePaused"] == true || !has_queue(c) {
        return None;
    }
    let item = c["outbox"].as_array_mut()?.remove(0);
    let text = item["text"].as_str()?;
    begin_prompt(c, text);
    Some(json!({"op":"send","text":text}))
}

fn interactive(v: &Value, sid: &Value) -> bool {
    let params = &v["params"];
    if v["id"].is_null() || params["sessionId"] != *sid {
        return false;
    }
    if v["method"] == "session/request_permission" {
        return true;
    }
    // Only Hermes' single-answer clarify form is supported.
    let schema = &params["requestedSchema"];
    let answer = &schema["properties"]["answer"];
    let multi = answer["type"] == "array";
    let item = if multi { &answer["items"] } else { answer };
    v["method"] == "elicitation/create"
        && params["mode"] == "form"
        && params["message"].is_string()
        && schema["type"] == "object"
        && schema["properties"]
            .as_object()
            .is_some_and(|p| p.len() == 1)
        && item["type"] == "string"
        && ((!multi && item.get("enum").is_none())
            || item["enum"]
                .as_array()
                .is_some_and(|a| !a.is_empty() && a.iter().all(Value::is_string)))
}

fn reply_result(request: &Value, q: &Value) -> Result<Value> {
    let params = &request["params"];
    if request["method"] == "elicitation/create" {
        // ACP request IDs can repeat after reconnecting to the same session.
        ensure!(request["questionId"] == q["questionId"], "Request expired");
        if q["skip"] == true {
            return Ok(json!({"action":"decline"}));
        }
        let answer = &q["answer"];
        let nonempty = |s: &Value| s.as_str().is_some_and(|s| !s.trim().is_empty());
        if params["requestedSchema"]["properties"]["answer"]["type"] == "array" {
            ensure!(
                answer
                    .as_array()
                    .is_some_and(|a| !a.is_empty() && a.iter().all(nonempty)),
                "Invalid answer"
            );
        } else {
            ensure!(nonempty(answer), "Invalid answer");
        }
        return Ok(json!({"action":"accept","content":{"answer":answer}}));
    }
    ensure!(
        q["option"].is_string()
            && params["options"]
                .as_array()
                .is_some_and(|a| { a.iter().any(|o| o["optionId"] == q["option"]) }),
        "Request expired"
    );
    Ok(json!({"outcome":{"outcome":"selected","optionId":q["option"]}}))
}

#[test]
fn clarify_only_accepts_the_active_sessions_answer_form() {
    let sid = json!("chat");
    let mut request = json!({"id":42,"method":"elicitation/create","questionId":"current",
    "params":{"mode":"form","sessionId":sid,"message":"Pick formats",
    "requestedSchema":{"type":"object","properties":{"answer":{
        "type":"array","items":{"type":"string","enum":["PDF","JSON"]}
    }}}}});
    assert!(interactive(&request, &sid));
    assert!(!interactive(&request, &json!("other")));
    for answer in [json!([]), json!([" "]), json!("PDF"), json!([1])] {
        assert!(reply_result(&request, &json!({"questionId":"current","answer":answer})).is_err());
    }
    let reply = json!({"questionId":"current","answer":["HTML"]});
    assert_eq!(
        reply_result(&request, &reply).unwrap()["content"]["answer"],
        json!(["HTML"])
    );
    request["params"]["requestedSchema"]["properties"]["extra"] = json!({"type":"string"});
    assert!(!interactive(&request, &sid));
    let permission =
        json!({"method":"session/request_permission","params":{"options":[{"optionId":"yes"}]}});
    assert!(reply_result(&permission, &reply).is_err());
}

fn apply_update(chat: &mut Value, u: &Value) {
    let kind = u["sessionUpdate"].as_str().unwrap_or("");
    match kind {
        "agent_thought_chunk" => {
            chat["phase"] = json!("thinking");
            // A single thinking phase can arrive in hundreds of text fragments.
            let rows = chat["messages"].as_array_mut().unwrap();
            if !rows
                .last()
                .is_some_and(|m| m["role"] == "thought" && m["messageId"] == u["messageId"])
            {
                rows.push(json!({"role":"thought","time":now(),"messageId":u["messageId"]}));
            }
        }
        "agent_message_chunk" | "user_message_chunk" => {
            if kind == "agent_message_chunk" {
                chat["phase"] = json!("responding");
            }
            let role = if kind == "agent_message_chunk" {
                "assistant"
            } else {
                "user"
            };
            let block = &u["content"];
            if block["type"] == "image" {
                let mime = block["mimeType"].as_str().unwrap_or("");
                if matches!(
                    mime,
                    "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                ) {
                    if let Some(data) = block["data"].as_str() {
                        message(chat, "image", &format!("data:{mime};base64,{data}"))
                    }
                }
            } else if let Some(text) = block["text"].as_str() {
                let last = chat["messages"].as_array_mut().unwrap().last_mut();
                if let Some(m) = last.filter(|m| m["role"] == role && role == "assistant") {
                    m["content"] = json!(format!("{}{text}", m["content"].as_str().unwrap_or("")));
                } else {
                    message(chat, role, text)
                }
            }
        }
        "tool_call" | "tool_call_update" => {
            if !u["toolCallId"].is_string() {
                return;
            }
            chat["phase"] = json!("tool");
            let rows = chat["messages"].as_array_mut().unwrap();
            let row = rows
                .iter_mut()
                .rev()
                .take_while(|m| m["role"] != "user")
                .find(|m| m["role"] == "tool" && m["toolCallId"] == u["toolCallId"]);
            let m = if let Some(row) = row {
                row
            } else {
                rows.push(json!({"role":"tool","time":now(),"toolCallId":u["toolCallId"]}));
                rows.last_mut().unwrap()
            };
            if u["kind"] == "think" || m["kind"] == "think" {
                *m = json!({"role":"tool","kind":"think","time":m["time"],"toolCallId":u["toolCallId"],"status":u["status"]});
            } else {
                // Hermes often sends full commands only in the start content.
                // The completion replaces content with the tool's result.
                if kind == "tool_call" && u["content"].is_array() {
                    m["startContent"] = u["content"].clone();
                }
                for k in [
                    "kind",
                    "title",
                    "status",
                    "locations",
                    "content",
                    "rawInput",
                    "rawOutput",
                ] {
                    if !u[k].is_null() {
                        m[k] = u[k].clone();
                    }
                }
            }
            if matches!(u["status"].as_str(), Some("completed" | "failed")) {
                chat["pending"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|p| p["params"]["toolCall"]["toolCallId"] != u["toolCallId"]);
                if chat["pending"].as_array().unwrap().is_empty() && chat["state"] == "attention" {
                    chat["state"] = json!("working")
                }
            }
        }
        "usage_update" => chat["usage"] = u.clone(),
        "config_option_update" => chat["options"] = u["configOptions"].clone(),
        "current_mode_update" => chat["mode"] = u["currentModeId"].clone(),
        "session_info_update" if u["title"].is_string() && chat["renamed"] != true => {
            chat["title"] = u["title"].clone()
        }
        _ => {}
    }
}

#[test]
fn activity_is_counted_per_turn_without_reasoning_text() {
    let mut c = json!({"messages":[],"pending":[]});
    for _ in 0..2 {
        message(&mut c, "user", "Check files");
        for id in ["a", "a", "b"] {
            apply_update(
                &mut c,
                &json!({"sessionUpdate":"agent_thought_chunk","messageId":id,
                "content":{"type":"text","text":"private test content"}}),
            );
        }
        apply_update(
            &mut c,
            &json!({"sessionUpdate":"tool_call","toolCallId":"read","kind":"read","title":"read_file: demo.rs"}),
        );
        apply_update(
            &mut c,
            &json!({"sessionUpdate":"tool_call_update","toolCallId":"read","status":"completed","title":null}),
        );
        apply_update(
            &mut c,
            &json!({"sessionUpdate":"tool_call","toolCallId":"think","kind":"think","title":"private test content"}),
        );
        apply_update(
            &mut c,
            &json!({"sessionUpdate":"tool_call_update","toolCallId":"think","status":"completed","rawOutput":"private test content"}),
        );
    }
    let rows = c["messages"].as_array().unwrap();
    assert_eq!(rows.iter().filter(|m| m["role"] == "thought").count(), 4);
    assert_eq!(
        rows.iter()
            .filter(|m| m["title"] == "read_file: demo.rs" && m["status"] == "completed")
            .count(),
        2
    );
    assert!(!c.to_string().contains("private test content"));
}

fn alert_body(before: &Value, chat: &Value, layout: &Value) -> Option<&'static str> {
    if layout["alerts"] == false || before == &chat["state"] {
        return None;
    }
    let es = layout["lang"] == "es";
    match chat["state"].as_str()? {
        "attention" => Some(if es {
            "Un agente requiere tu atención."
        } else {
            "An agent needs your attention."
        }),
        "completed" if chat["stopReason"] == "end_turn" => Some(if es {
            "Un agente terminó su tarea."
        } else {
            "An agent finished its task."
        }),
        _ => None,
    }
}

#[test]
fn alerts_only_on_attention_or_finished_work() {
    let working = json!("working");
    let done = json!({"state":"completed","stopReason":"end_turn"});
    assert_eq!(
        alert_body(&working, &done, &json!({"lang":"es"})),
        Some("Un agente terminó su tarea.")
    );
    assert_eq!(alert_body(&working, &done, &json!({"alerts":false})), None);
    assert_eq!(alert_body(&done["state"], &done, &Value::Null), None);
    assert_eq!(
        alert_body(
            &working,
            &json!({"state":"completed","stopReason":"cancelled"}),
            &Value::Null
        ),
        None
    );
    assert_eq!(
        alert_body(&working, &json!({"state":"working"}), &Value::Null),
        None
    );
    assert!(alert_body(&working, &json!({"state":"attention"}), &Value::Null).is_some());
}

fn change(app: &Shared, key: &str, f: impl FnOnce(&mut Value)) -> Result<()> {
    let mut sound = true;
    let notification = app.change(|d| {
        let chat = &mut d["chats"][key];
        let before = chat["state"].clone();
        f(chat);
        sound = d["layout"]["alertSound"] != false;
        Ok(json!(alert_body(&before, &d["chats"][key], &d["layout"])))
    })?;
    if cfg!(target_os = "macos")
        && let Some(body) = notification.as_str().map(str::to_owned)
    {
        let key = key.to_owned();
        let focus = app.file.with_file_name("focus");
        thread::spawn(move || {
            if notify_helper(&key, &body, &focus, sound).is_ok() {
                return;
            }
            let audio = if sound { " sound name \"default\"" } else { "" };
            let _ = Command::new("/usr/bin/osascript")
                .args([
                    "-e",
                    &format!("display notification \"{body}\" with title \"Hermes ADE\"{audio}"),
                ])
                .status();
        });
    }
    Ok(())
}

fn notify_helper(key: &str, body: &str, focus: &std::path::Path, sound: bool) -> Result<()> {
    static HELPER: std::sync::Mutex<Option<Child>> = std::sync::Mutex::new(None);
    let exe = std::env::current_exe()?;
    let bundle = exe.ancestors().nth(3).context("Not bundled")?;
    let helper = bundle.join(hermes_ade::ALERTS_HELPER);
    ensure!(helper.is_file(), "No notification helper");
    let mut child = HELPER.lock().unwrap();
    if let Some(process) = child.as_mut()
        && process.try_wait()?.is_some()
    {
        *child = None
    }
    if child.is_none() {
        *child = Some(
            Command::new(helper)
                .arg(focus)
                .arg(bundle)
                .stdin(Stdio::piped())
                .spawn()?,
        );
    }
    writeln!(
        child.as_mut().unwrap().stdin.as_mut().unwrap(),
        "{key}\t{body}\t{sound}"
    )?;
    Ok(())
}

// A load may replay only part of a conversation. Preserve local timestamps
// and activity, and only append a continuation of the saved messages.
fn restore_messages(saved: &mut Vec<Value>, replay: &mut Vec<Value>) {
    if replay.len() > saved.len()
        && saved.iter().zip(replay.iter()).all(|(a, b)| {
            a["role"] == b["role"]
                && a["content"] == b["content"]
                && a["toolCallId"] == b["toolCallId"]
        })
    {
        saved.extend(replay.drain(saved.len()..));
    }
}

#[test]
fn replay_preserves_local_tool_records_and_manual_titles() {
    let mut chat = json!({"title":"Review","renamed":true});
    apply_update(
        &mut chat,
        &json!({"sessionUpdate":"session_info_update","title":"Remote title"}),
    );
    assert_eq!(chat["title"], "Review");

    let original = vec![
        json!({"role":"user","content":"check","time":1}),
        json!({"role":"tool","toolCallId":"a","status":"completed","time":2}),
    ];
    let mut saved = original.clone();
    restore_messages(&mut saved, &mut vec![original[0].clone()]);
    assert_eq!(saved, original);
    let mut replay = vec![
        original[0].clone(),
        json!({"role":"tool","toolCallId":"b"}),
        json!({"role":"assistant","content":"done"}),
    ];
    restore_messages(&mut saved, &mut replay);
    assert_eq!(saved, original);
    replay[1]["toolCallId"] = json!("a");
    restore_messages(&mut saved, &mut replay);
    assert_eq!(saved[..2], original);
    assert_eq!(saved[2]["content"], "done");
}

#[test]
fn replay_only_extends_matching_history() {
    let mut saved = vec![json!({"role":"user","content":"check","time":1})];
    let answer = json!({"role":"assistant","content":"done"});
    restore_messages(&mut saved, &mut vec![answer.clone(), answer.clone()]);
    assert_eq!(saved.len(), 1);
    let mut replay = vec![
        json!({"role":"user","content":"check","time":2}),
        answer.clone(),
    ];
    restore_messages(&mut saved, &mut replay);
    assert_eq!(saved[0]["time"], 1);
    assert_eq!(saved[1], answer);
}

fn prompt_blocks(text: &str, context: &str) -> Value {
    let mut blocks = vec![json!({"type":"text","text":text})];
    // Leave slash commands and their arguments intact. Absolute paths such
    // as /src/main.rs at the beginning of a prompt are ordinary text.
    let slash = text
        .split_whitespace()
        .next()
        .and_then(|word| word.strip_prefix('/'))
        .is_some_and(|name| !name.is_empty() && !name.contains('/'));
    if !slash {
        // Hermes joins ACP text blocks with one newline.
        blocks.push(json!({"type":"text","text":&context[1..]}));
    }
    Value::Array(blocks)
}

#[test]
fn only_normal_prompts_include_the_exact_project_directory() {
    let context = project_context(&json!({"root":"/repo/a \"worktree\""}));
    assert!(context.contains(r#""/repo/a \"worktree\"""#));
    for text in ["/new", " /model test", "/reset"] {
        assert_eq!(
            prompt_blocks(text, &context),
            json!([{"type":"text","text":text}])
        );
    }
    let text = "/src/main.rs needs review";
    let blocks = prompt_blocks(text, &context);
    assert_eq!(blocks[0]["text"], text);
    assert_eq!(
        format!("\n{}", blocks[1]["text"].as_str().unwrap()),
        context
    );
}

fn run(app: &Shared, key: &str, mut conn: Connection, project: Value, chat: Value) -> Result<()> {
    let cwd = &project["root"];
    let context = project_context(&project);
    let existing = chat["sid"].is_string();
    let profile = field(&chat, "profile")?;
    let mut replay = json!({"messages":[],"pending":[]});
    let result = if existing {
        let matches = match gateway::rpc(
            &project,
            profile,
            "session.info",
            json!({"session_id":chat["sid"]}),
        ) {
            Ok(info) if info["cwd"].is_string() => info["cwd"] == *cwd,
            _ => conn
                .list(field(&project, "root")?)?
                .iter()
                .any(|v| v["sessionId"] == chat["sid"]),
        };
        ensure!(
            matches,
            "Session not found in this exact directory. Check the project and profile before reconnecting."
        );
        conn.call(
            "session/load",
            json!({"sessionId":chat["sid"],"cwd":cwd,"mcpServers":[]}),
            |u| {
                apply_update(&mut replay, u);
                Ok(())
            },
        )?
    } else {
        conn.call(
            "session/new",
            json!({"cwd":cwd,"mcpServers":[]}),
            |_| Ok(()),
        )?
    };
    let sid = if existing {
        chat["sid"].clone()
    } else {
        json!(field(&result, "sessionId")?)
    };
    let requested = (!existing && chat["yolo"] == true).then_some(true);
    let permission = gateway::yolo(&project, profile, &sid, requested);
    if requested.is_some() {
        ensure!(
            matches!(permission, Ok(true)),
            "Hermes could not confirm YOLO for this session"
        )
    }
    change(app, key, |c| {
        c["yolo"] = json!(permission.ok());
        if existing {
            for row in replay["messages"].as_array_mut().unwrap() {
                if row["role"] == "user"
                    && let Some(text) = row["content"]
                        .as_str()
                        .and_then(|s| s.strip_suffix(&context))
                {
                    row["content"] = json!(text);
                }
            }
            restore_messages(
                c["messages"].as_array_mut().unwrap(),
                replay["messages"].as_array_mut().unwrap(),
            );
        }
        c["sid"] = sid.clone();
        c["connected"] = json!(true);
        c["state"] = json!("idle");
        c["options"] = result["configOptions"].clone();
        c["models"] = result["models"].clone();
    })?;
    let read_counter = || {
        session_usage(&project, &json!({"profile":profile,"sid":sid}), false)
            .ok()
            .and_then(|data| host_counter(&data))
    };
    let mut fresh = !existing;
    let mut previous = if existing { read_counter() } else { None };
    let mut calls = HashMap::new();
    let mut queued: HashMap<String, Value> = HashMap::new();
    loop {
        match conn.rx.recv()? {
            Event::Closed => bail!("Hermes disconnected"),
            Event::Client(q) => match field(&q, "op")? {
                "send" => {
                    let req = conn.send(
                        "session/prompt",
                        json!({"sessionId":sid,"prompt":prompt_blocks(q["text"].as_str().context("Missing text")?, &context)}),
                    )?;
                    calls.insert(req, q);
                }
                "cancel" => conn.write(
                    json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":sid}}),
                )?,
                "reply" => {
                    conn.write(json!({"jsonrpc":"2.0","id":q["request"],"result":q["result"]}))?;
                    // A resumed request has no outstanding local prompt response.
                    if !calls.values().any(|v| v["op"] == "send") {
                        let mut next = None;
                        change(app, key, |c| {
                            if c["pending"] == json!([]) {
                                c["state"] = json!("idle");
                                next = advance(c);
                            }
                        })?;
                        if let Some(q) = next {
                            conn.tx.send(Event::Client(q))?;
                        }
                    }
                }
                "configure" => {
                    if calls.values().any(|v| v["op"] == "send") {
                        queued.insert(field(&q, "config")?.to_string(), q);
                        continue;
                    }
                    let req = conn.send(
                        "session/set_config_option",
                        json!({"sessionId":sid,"configId":q["config"],"value":q["value"]}),
                    )?;
                    calls.insert(req, q);
                }
                _ => {}
            },
            Event::Server(v)
                if v["method"] == "session/update" && v["params"]["sessionId"] == sid =>
            {
                let u = &v["params"]["update"];
                change(app, key, |c| {
                    apply_update(c, u);
                    if c["state"] == "working" {
                        c["updated"] = json!(now())
                    }
                })?;
            }
            Event::Server(mut v) if interactive(&v, &sid) => {
                if v["method"] == "elicitation/create" {
                    v["questionId"] = json!(id());
                }
                change(app, key, |c| {
                    c["pending"].as_array_mut().unwrap().push(v);
                    c["state"] = json!("attention");
                    c["updated"] = json!(now());
                })?;
            }
            Event::Server(v) if v["method"].is_string() => {
                if v.get("id").is_some() {
                    conn.refuse(&v)?
                }
            }
            Event::Server(v) => {
                let Some(q) = v["id"].as_u64().and_then(|n| calls.remove(&n)) else {
                    continue;
                };
                let prompt = q["op"] == "send";
                let mut next = None;
                let mut turn = None;
                change(app, key, |c| {
                    if prompt {
                        c["pending"] = json!([]);
                        c["state"] = json!("completed");
                        c["stopReason"] = v["result"]["stopReason"].clone();
                        c["phase"] = Value::Null;
                        c["updated"] = json!(now());
                        if let Some(index) = c["messages"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .rposition(|m| m["role"] == "user")
                            && let Some(start) = c["messages"][index]["time"].as_u64()
                            && v["result"]["stopReason"] == "end_turn"
                        {
                            c["messages"][index]["durationMs"] = json!(now().saturating_sub(start));
                            turn = Some(index);
                        }
                        if !v["result"]["usage"].is_null() {
                            c["tokens"] = v["result"]["usage"].clone()
                        }
                    } else {
                        c["queued"]
                            .as_object_mut()
                            .unwrap()
                            .remove(q["config"].as_str().unwrap());
                        if v["result"]["configOptions"].is_array() {
                            c["options"] = v["result"]["configOptions"].clone()
                        }
                    }
                    if !v["error"].is_null() {
                        c["state"] = json!("attention");
                        c["error"] = v["error"]["message"].clone();
                        c["queuePaused"] = json!(has_queue(c));
                    } else if prompt && v["result"]["stopReason"] != "end_turn" {
                        c["queuePaused"] = json!(has_queue(c));
                    } else {
                        next = advance(c);
                    }
                })?;
                if let Some(q) = next {
                    conn.tx.send(Event::Client(q))?;
                }
                if prompt {
                    for (_, setting) in queued.drain() {
                        conn.tx.send(Event::Client(setting))?
                    }
                    // Publish completion before reading host counters. The next
                    // prompt cannot reach Hermes until this snapshot is taken.
                    let current = v["result"]["usage"]["totalTokens"]
                        .as_u64()
                        .filter(|n| *n > 0)
                        .map(|n| ("acp".to_owned(), n))
                        .or_else(read_counter);
                    if let Some(index) = turn
                        && let Some(tokens) =
                            turn_tokens(previous.as_ref(), current.as_ref(), fresh)
                    {
                        change(app, key, |c| {
                            c["messages"][index]["turnTokens"] = json!(tokens)
                        })?;
                    }
                    previous = current;
                    fresh = false;
                }
            }
        }
    }
}

fn open(app: &Shared, key: String, project: Value, chat: Value) -> Result<()> {
    let app = app.clone();
    thread::spawn(move || {
        let execute = || -> Result<()> {
            let conn = Connection::open(&project, field(&chat, "profile")?)?;
            app.agents.lock().unwrap().insert(
                key.clone(),
                Agent {
                    tx: conn.tx.clone(),
                },
            );
            run(&app, &key, conn, project, chat)
        };
        let err = execute().unwrap_err();
        app.agents.lock().unwrap().remove(&key);
        let _ = change(&app, &key, |c| {
            c["connected"] = json!(false);
            c["state"] = json!("attention");
            c["pending"] = json!([]);
            c["queued"] = json!({});
            c["queuePaused"] = json!(has_queue(c));
            c["error"] = json!(err.to_string());
        });
    });
    Ok(())
}

pub fn request(app: &Shared, q: &Value, desktop: bool) -> Result<Value> {
    let op = field(q, "op")?;
    if op == "chat" || op == "history" {
        let project = app.project(q)?;
        let profile = field(q, "profile")?;
        ensure!(
            project["profiles"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s == profile),
            "Unknown profile"
        );
        if op == "history" {
            let rows = Connection::open(&project, profile)?.list(field(&project, "root")?)?;
            return app.change(|d|{
                let mut count=0;
                for row in rows{
                    let found=d["chats"].as_object().unwrap().values().any(|v|v["project"]==project["id"]&&v["profile"]==profile&&v["sid"]==row["sessionId"]);
                    if found{continue}
                    let key=id();
                    d["chats"][&key]=json!({"id":key,"project":project["id"],"profile":profile,"title":row["title"],"sid":row["sessionId"],"updated":row["updatedAt"],"state":"idle","messages":[],"queued":{},"pending":[],"external":true});
                    count+=1;
                }
                Ok(json!(count))
            });
        }
        let yolo = q["permission"] == "yolo";
        ensure!(
            q["permission"] == "profile" || yolo && desktop && q["confirmed"] == true,
            "Permission unavailable"
        );
        let key = id();
        let chat = json!({"id":key,"project":project["id"],"profile":profile,"yolo":yolo,"started":now(),"updated":now(),"messages":[],"pending":[],"queued":{},"state":"working"});
        app.change(|d| {
            d["chats"][&key] = chat.clone();
            Ok(Value::Null)
        })?;
        open(app, key.clone(), project, chat)?;
        return Ok(json!(key));
    }
    let key = field(q, "id")?;
    if matches!(op, "quotas" | "toolReport") {
        let chat = app.data.lock().unwrap()["chats"][key].clone();
        ensure!(chat["connected"] == true, "Reconnect first");
        if op == "toolReport" {
            return gateway::tool_report(&app.project(&chat)?, &chat, q["turn"].as_u64());
        }
        return gateway::quotas(&app.project(&chat)?, field(&chat, "profile")?, &chat["sid"]);
    }
    if op == "permission" {
        let enable = q["enabled"].as_bool().context("Invalid permission")?;
        ensure!(
            !enable || desktop && q["confirmed"] == true,
            "Explicit desktop confirmation required"
        );
        let chat = app.data.lock().unwrap()["chats"][key].clone();
        ensure!(
            chat["connected"] == true && chat["sid"].is_string(),
            "Reconnect first"
        );
        let active = gateway::yolo(
            &app.project(&chat)?,
            field(&chat, "profile")?,
            &chat["sid"],
            Some(enable),
        );
        // A lost acknowledgment leaves the effective mode unknown.
        change(app, key, |c| c["yolo"] = json!(active.as_ref().ok()))?;
        ensure!(active? == enable, "Hermes refused the permission change");
        return Ok(Value::Null);
    }
    // A provider can be connected after ACP advertised its initial options.
    // Verify new choices against this session outside the state lock.
    let mut verified_sid = None;
    if op == "configure" && q["config"] == "model" {
        let c = app.data.lock().unwrap()["chats"][key].clone();
        if !advertised(&c, q) {
            let catalog = gateway::model_options(&app.project(&c)?, &c)?;
            ensure!(
                gateway::offered(&catalog, &q["value"]).is_some(),
                "Unsupported model"
            );
            verified_sid = Some(c["sid"].clone());
        }
    }
    let mut next = None;
    let chat = app.change(|d| {
        ensure!(d["chats"][key].is_object(), "Unknown chat");
        let c = &mut d["chats"][key];
        match op {
            "rename" => {
                c["title"] = json!(field(q, "title")?);
                c["renamed"] = json!(true)
            }
            "archive" => {
                ensure!(
                    c["state"] != "working" && c["pending"] == json!([]) && !has_queue(c),
                    "Resolve pending work first"
                );
                c["archived"] = json!(q["archived"] == true)
            }
            "retry" => {
                ensure!(
                    c["connected"] != true && c["state"] != "working",
                    "Already connected"
                );
                c["state"] = json!("working");
                c["error"] = Value::Null;
            }
            "dequeue" => {
                let item = field(q, "item")?;
                let list = c["outbox"].as_array_mut().context("Queue empty")?;
                let index = list
                    .iter()
                    .position(|v| v["id"] == item)
                    .context("Message no longer queued")?;
                list.remove(index);
                if list.is_empty() {
                    c["queuePaused"] = json!(false);
                }
            }
            "enqueue" | "resumeQueue" | "send" => {
                ensure!(
                    c["connected"] == true && c["archived"] != true,
                    "Reconnect first"
                );
                if op == "resumeQueue" {
                    ensure!(ready(c) && has_queue(c), "Queue unavailable");
                    c["queuePaused"] = json!(false);
                    next = advance(c);
                } else {
                    let text = q["text"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .context("Empty message")?;
                    if op == "send" {
                        ensure!(ready(c) && !has_queue(c), "Agent busy");
                        begin_prompt(c, text);
                        next = Some(q.clone());
                    } else {
                        if !has_queue(c) {
                            c["outbox"] = json!([]);
                            c["queuePaused"] = json!(false);
                        }
                        c["outbox"]
                            .as_array_mut()
                            .unwrap()
                            .push(json!({"id":id(),"text":text}));
                        next = advance(c);
                    }
                }
            }
            _ => {
                ensure!(c["connected"] == true, "Reconnect first");
                match op {
                    "reply" => {
                        let pending = c["pending"].as_array_mut().unwrap();
                        let index = pending
                            .iter()
                            .position(|p| p["id"] == q["request"])
                            .context("Request expired")?;
                        let result = reply_result(&pending[index], q)?;
                        next = Some(json!({"op":"reply","request":q["request"],"result":result}));
                        pending.remove(index);
                        if pending.is_empty() {
                            c["state"] = json!("working")
                        }
                    }
                    "configure" => {
                        let k = field(q, "config")?;
                        ensure!(
                            matches!(k, "model" | "reasoning_effort")
                                && (verified_sid.as_ref() == Some(&c["sid"]) || advertised(c, q)),
                            "Unsupported option"
                        );
                        ensure!(c["queued"][k].is_null(), "Change pending");
                        c["queued"][k] = q["value"].clone();
                    }
                    "cancel" => c["queuePaused"] = json!(has_queue(c)),
                    _ => bail!("Unknown operation"),
                }
                next.get_or_insert_with(|| q.clone());
            }
        }
        Ok(c.clone())
    })?;
    if let Some(command) = next {
        app.agents
            .lock()
            .unwrap()
            .get(key)
            .context("Agent disconnected")?
            .tx
            .send(Event::Client(command))?;
    }
    if op == "retry" {
        open(app, key.to_owned(), app.project(&chat)?, chat)?
    }
    Ok(Value::Null)
}
