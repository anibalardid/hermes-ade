//! Session controls that ACP doesn't expose. Tickets stay inside the service.
use super::host::{command, field, ssh};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    net::TcpStream,
    process::{Child, Command, Stdio},
    time::Duration,
};
use tungstenite::{Message, client::IntoClientRequest};

struct Tunnel(Child);
impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
impl Read for Tunnel {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        self.0.stdout.as_mut().unwrap().read(b)
    }
}
impl Write for Tunnel {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.0.stdin.as_mut().unwrap().write(b)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.stdin.as_mut().unwrap().flush()
    }
}
trait Stream: Read + Write {}
impl Stream for Tunnel {}
impl Stream for TcpStream {}

pub fn rpc(p: &Value, profile: &str, method: &str, params: Value) -> Result<Value> {
    let host = p["host"].as_str().unwrap();
    let out = command(
        host,
        "/",
        &[
            field(p, "exe")?,
            "-p",
            profile,
            "gateway",
            "attach",
            "--json",
        ],
    )?
    .output()?;
    ensure!(out.status.success(), "Gateway unavailable");
    let grant: Value = serde_json::from_slice(&out.stdout)?;
    let url = field(&grant, "url")?;
    let port = url
        .strip_prefix("ws://127.0.0.1:")
        .and_then(|s| s.strip_suffix("/api/ws"))
        .context("Expected a local gateway")?
        .parse::<u16>()?;
    let mut request = url.into_client_request()?;
    let protocols = format!(
        "hermes-gateway-v1, hermes-gateway-ticket.{}",
        field(&grant, "ticket")?
    );
    request
        .headers_mut()
        .insert("sec-websocket-protocol", protocols.parse()?);
    let stream: Box<dyn Stream> = if host.is_empty() {
        let socket = TcpStream::connect(("127.0.0.1", port))?;
        // Hermes allows 30 seconds for shell.exec before it returns a timeout.
        socket.set_read_timeout(Some(Duration::from_secs(if method == "shell.exec" {
            35
        } else {
            15
        })))?;
        Box::new(socket)
    } else {
        let args = ssh(host, false)?;
        Box::new(Tunnel(
            Command::new("ssh")
                .args(["-W", &format!("127.0.0.1:{port}")])
                .args(&args[1..])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?,
        ))
    };
    let (mut ws, _) = tungstenite::client(request, stream)
        .map_err(|_| anyhow::anyhow!("Gateway handshake failed"))?;
    ws.send(Message::text(
        json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}).to_string(),
    ))?;
    loop {
        let msg = ws.read()?;
        if msg.is_close() {
            bail!("Gateway closed")
        }
        if !msg.is_text() {
            continue;
        }
        let v: Value = serde_json::from_str(msg.to_text()?)?;
        if v["id"] == 1 {
            ensure!(v["error"].is_null(), "Gateway refused {method}");
            return Ok(v["result"].clone());
        }
    }
}

fn require_idle(chat: &Value) -> Result<()> {
    ensure!(
        chat["connected"] == true
            && chat["archived"] != true
            && chat["state"] != "working"
            && chat["pending"] == json!([])
            && chat["queued"] == json!({})
            && !chat["outbox"].as_array().is_some_and(|a| !a.is_empty()),
        "Session unavailable"
    );
    Ok(())
}

pub fn shell_exec(p: &Value, chat: &Value, q: &Value) -> Result<Value> {
    require_idle(chat)?;
    let profile = field(chat, "profile")?;
    let command = field(q, "command")?;
    let sid = field(chat, "sid")?;
    let info = rpc(p, profile, "session.info", json!({"session_id":sid}))?;
    ensure!(info["cwd"] == p["root"], "Session directory changed");
    // Never fall back to executing on the Mac or retry a lost response.
    let result = rpc(
        p,
        profile,
        "shell.exec",
        json!({"session_id":sid, "command":command}),
    )?;
    let code = result["code"].as_i64().context("Missing command status")?;
    Ok(
        json!({"code":code,"stdout":result["stdout"].as_str().unwrap_or_default(),
              "stderr":result["stderr"].as_str().unwrap_or_default()}),
    )
}

// Match the full prompt sequence, including repeats. A partial or compacted
// history cannot safely attribute calls to a specific turn.
fn turn_tools(chat: &Value, history: &Value, turn: u64, context: &str) -> Option<Vec<String>> {
    let rows = chat["messages"].as_array()?;
    let remote = history["messages"].as_array()?;
    let mut prompts = rows.iter().enumerate().filter(|(_, m)| m["role"] == "user");
    let mut calls = Vec::new();
    let mut found = false;
    let mut active = false;
    for m in remote {
        if m["role"] == "user" {
            let (i, local) = prompts.next()?;
            let text = m["text"].as_str()?;
            if local["content"].as_str()?.trim()
                != text.strip_suffix(context).unwrap_or(text).trim()
            {
                return None;
            }
            active = i as u64 == turn;
            found |= active;
        } else if active && m["role"] == "tool" {
            calls.push(m["name"].as_str().unwrap_or("tool").to_owned());
        }
    }
    (found && prompts.next().is_none()).then_some(calls)
}

pub fn tool_report(p: &Value, chat: &Value, turn: Option<u64>) -> Result<Value> {
    let profile = field(chat, "profile")?;
    let params = json!({"session_id":field(chat,"sid")?});
    let info = rpc(p, profile, "session.info", params.clone())?;
    ensure!(info["cwd"] == p["root"], "Session directory changed");
    // Hermes can expose only the discovery tools to the model. tools.show
    // returns the session catalog before that filtering, including MCP tools.
    let catalog = rpc(p, profile, "tools.show", params.clone()).ok();
    let calls = turn.and_then(|i| {
        turn_tools(
            chat,
            &rpc(p, profile, "session.history", params).ok()?,
            i,
            &super::host::project_context(p),
        )
    });
    Ok(tool_inventory(&info, catalog.as_ref(), calls))
}

// Explicitly select display fields. Session info also contains credentials,
// system prompts and potentially sensitive MCP error messages.
fn tool_inventory(info: &Value, catalog: Option<&Value>, calls: Option<Vec<String>>) -> Value {
    let mut tools = std::collections::BTreeMap::new();
    for (group, names) in info["tools"].as_object().into_iter().flatten() {
        let names: Vec<_> = names
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        if !names.is_empty() {
            tools.insert(group, names);
        }
    }
    let catalog = catalog
        .and_then(|c| c["sections"].as_array())
        .map(|sections| {
            let mut groups = std::collections::BTreeMap::new();
            for section in sections {
                let Some(group) = section["name"].as_str() else {
                    continue;
                };
                let names: Vec<_> = section["tools"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|t| t["name"].as_str())
                    .collect();
                if !names.is_empty() {
                    groups.insert(group, names);
                }
            }
            groups
        });
    let servers: Vec<_> = info["mcp_servers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| {
            let count = s["tools"].as_u64().or_else(|| s["tool_count"].as_u64());
            Some(json!({"name":s["name"].as_str()?,"status":s["status"].as_str(),"count":count}))
        })
        .collect();
    json!({"tools":tools,"catalog":catalog,"servers":servers,"calls":calls,
        "provider":info["provider"].as_str(),"terminal":info["terminal_backend"].as_str()})
}

#[test]
fn tool_inventory_limits_metadata_and_reads_both_mcp_counts() {
    let info = json!({"provider":"ollama-cloud","terminal_backend":"local","system_prompt":"private",
        "tools":{"web":["web_extract"]},"mcp_servers":[{"name":"one","tools":0,"error":"private"},
        {"name":"two","tool_count":3}]});
    let catalog = json!({"sections":[{"name":"web","tools":[{"name":"web_search","description":"private"}]}]});
    let report = tool_inventory(&info, Some(&catalog), None);
    assert_eq!(report["tools"]["web"], json!(["web_extract"]));
    assert_eq!(report["catalog"]["web"], json!(["web_search"]));
    assert!(tool_inventory(&info, None, None)["catalog"].is_null());
    assert_eq!(report["provider"], "ollama-cloud");
    assert_eq!(report["terminal"], "local");
    assert_eq!(report["servers"][0]["count"], 0);
    assert_eq!(report["servers"][1]["count"], 3);
    assert!(!report.to_string().contains("private"));
}

#[test]
fn history_requires_exact_turn_alignment() {
    let chat = json!({"messages":[{"role":"user","content":"again"},{"role":"assistant"},{"role":"user","content":"again"}]});
    let mut history = json!({"messages":[{"role":"user","text":"again"},{"role":"tool","name":"web_search","args":{"private":true}},{"role":"user","text":"again"},{"role":"tool","name":"mcp_lookup"}]});
    let context = super::host::project_context(&json!({"root":"/repo"}));
    history["messages"][2]["text"] = json!(format!("again{context}"));
    assert_eq!(
        turn_tools(&chat, &history, 0, &context).unwrap(),
        ["web_search"]
    );
    assert_eq!(
        turn_tools(&chat, &history, 2, &context).unwrap(),
        ["mcp_lookup"]
    );
    assert!(turn_tools(&chat, &history, 2, "different").is_none());
    history["messages"].as_array_mut().unwrap().remove(0);
    assert!(turn_tools(&chat, &history, 0, &context).is_none());
}

pub fn quotas(p: &Value, profile: &str, sid: &Value) -> Result<Value> {
    let catalog = rpc(
        p,
        profile,
        "model.options",
        json!({"session_id":sid,"explicit_only":true,"picker_usage":true}),
    )?;
    let providers = catalog["providers"]
        .as_array()
        .context("No provider data")?;
    Ok(Value::Array(providers.iter().flat_map(windows).collect()))
}

fn windows(provider: &Value) -> Vec<Value> {
    let mut rows = Vec::new();
    let usage = &provider["usage"];
    let accounts = usage["accounts"].as_array().filter(|a| !a.is_empty());
    let sources = accounts
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(usage));
    for (index, source) in sources.iter().enumerate() {
        for w in source["windows"].as_array().into_iter().flatten() {
            if let Some(used) = w["used_percent"].as_f64() {
                rows.push(json!({"provider":provider["name"],"account":accounts.map(|_|index+1),"label":w["label"],"remaining":(100.0-used).clamp(0.0,100.0),"reset":w["resets_at"]}));
            }
        }
    }
    let limit = &provider["limit"];
    if limit["scope"] == "account" {
        rows.push(json!({"provider":provider["name"],"remaining":0,"reset":limit["resets_at"]}));
    } else if let Some(models) = limit["models"].as_object() {
        for (model, reset) in models {
            rows.push(
                json!({"provider":provider["name"],"label":model,"model":model,"remaining":0,"reset":reset}),
            );
        }
    }
    rows
}

// Only send display fields to the client. Catalogs can also contain account
// identifiers, credential hints, model endpoint URLs and authentication errors.
pub fn inventory(providers: &[Value]) -> Value {
    Value::Array(
        providers
            .iter()
            .filter_map(|p| {
                let slug = p["slug"].as_str()?;
                let models: Vec<_> = p["models"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                Some(
                    json!({"slug":slug,"name":p["name"].as_str().unwrap_or(slug),
            "models":models,"windows":windows(p)}),
                )
            })
            .collect(),
    )
}

pub fn model_options(p: &Value, chat: &Value) -> Result<Value> {
    ensure!(chat["connected"] == true, "Reconnect first");
    let catalog = rpc(
        p,
        field(chat, "profile")?,
        "model.options",
        json!({"session_id":field(chat,"sid")?, "explicit_only":true}),
    )?;
    let providers: Vec<_> = catalog["providers"]
        .as_array()
        .context("Missing catalog")?
        .iter()
        .filter(|r| r["authenticated"] != false)
        .cloned()
        .collect();
    Ok(json!({"providers":inventory(&providers)}))
}

pub fn offered(catalog: &Value, value: &Value) -> Option<(String, String)> {
    let id = value.as_str()?;
    for provider in catalog["providers"].as_array()? {
        let slug = provider["slug"].as_str()?;
        if let Some(model) = id.strip_prefix(slug).and_then(|s| s.strip_prefix(':'))
            && provider["models"].as_array()?.iter().any(|m| m == model)
        {
            return Some((slug.to_owned(), model.to_owned()));
        }
    }
    None
}

// Older running services only accept their initial ACP choices. Until the next
// restart use Hermes' session-scoped control, preserving its confirmation step.
pub fn switch_model(p: &Value, chat: &Value, q: &Value) -> Result<Value> {
    require_idle(chat)?;
    let profile = field(chat, "profile")?;
    let sid = field(chat, "sid")?;
    let (provider, model) =
        offered(&model_options(p, chat)?, &q["value"]).context("Unsupported model")?;
    let snap = rpc(
        p,
        profile,
        "session.resume",
        json!({"session_id":sid,"omit_messages":true}),
    )?;
    ensure!(
        snap["session_id"] == sid
            && snap["info"]["cwd"] == p["root"]
            && snap["running"] != true
            && snap["revision"].is_u64()
            && snap["execution_generation"].is_u64(),
        "Session changed"
    );
    let mut payload = json!({"provider":provider,"model":model});
    if let Some(confirm) = q["confirm"].as_str() {
        ensure!(
            snap["revision"] == q["revision"] && snap["execution_generation"] == q["generation"],
            "Session changed"
        );
        payload["confirm"] = json!(confirm);
    }
    let result = rpc(
        p,
        profile,
        "session.mutate",
        json!({
            "session_id":sid, "operation":"model", "payload":payload, "request_id":crate::id(),
            "expected_revision":snap["revision"], "expected_generation":snap["execution_generation"]
        }),
    )?;
    ensure!(result["session_id"] == sid, "Session changed");
    if result["status"] == "confirmation_required" {
        return Ok(
            json!({"message":field(&result,"confirm_message")?, "confirm":field(&result,"confirm")?,
            "revision":snap["revision"], "generation":snap["execution_generation"]}),
        );
    }
    ensure!(result["revision"].is_u64(), "Switch refused");
    Ok(json!({}))
}

#[test]
fn catalog_checks_the_full_provider_and_model_id() {
    let catalog = json!({"providers":[{"slug":"custom:local","models":["fast:latest"]},{"slug":"xai-oauth","models":["grok-4.6"]}]});
    assert_eq!(
        offered(&catalog, &json!("custom:local:fast:latest")),
        Some(("custom:local".into(), "fast:latest".into()))
    );
    assert!(offered(&catalog, &json!("xai-oauth:grok-4.6")).is_some());
    assert!(offered(&catalog, &json!("xai:grok-4.6")).is_none());
    assert!(offered(&catalog, &json!("xai-oauth:fast:latest")).is_none());
}

pub fn provider_usage(p: &Value, chat: &Value) -> Result<Value> {
    let profile = field(chat, "profile")?;
    let sid = field(chat, "sid")?;
    let info = rpc(p, profile, "session.info", json!({"session_id":sid})).unwrap_or_default();
    let mut result = json!({});
    if info["cwd"] == p["root"] && info["usage"].is_object() {
        for k in [
            "context_used",
            "context_max",
            "cache_hit_pct",
            "input",
            "output",
            "total",
            "calls",
            "reasoning",
        ] {
            if info["usage"][k].is_number() {
                result["live"][k] = info["usage"][k].clone();
            }
        }
        result["live"]["estimated"] = json!(info["usage"]["context_estimated"] == true);
        if let Some(model) = info["usage"]["model"].as_str() {
            result["live"]["model"] = json!(model);
        }
    }
    // `picker_usage` only fetches on-demand windows, not the normal catalog.
    let mut providers = Vec::new();
    for picker in [false, true] {
        if let Ok(mut catalog) = rpc(
            p,
            profile,
            "model.options",
            json!({"session_id":sid,"explicit_only":true,"picker_usage":picker}),
        ) && let Some(rows) = catalog["providers"].as_array_mut()
        {
            providers.append(rows);
        }
    }
    result["providers"] = inventory(&providers);
    Ok(result)
}

#[test]
fn provider_inventory_keeps_shared_limits_without_leaking_account_fields() {
    let report = inventory(&[
        json!({"slug":"cloud","name":"Cloud","api_url":"private","models":["alpha","beta"],
          "usage":{"accounts":[{"id":"private","windows":[{"label":"Week","used_percent":28.5}]}]}}),
        json!({"slug":"local","models":["demo"]}),
    ]);
    assert_eq!(report[0]["windows"][0]["remaining"], 71.5);
    assert_eq!(report[0]["windows"][0]["account"], 1);
    assert_eq!(report[1]["windows"], json!([]));
    assert!(!report.to_string().contains("private"));
}

pub fn yolo(p: &Value, profile: &str, sid: &Value, enable: Option<bool>) -> Result<bool> {
    let mut params = json!({"session_id":sid,"key":"yolo"});
    let method = if let Some(value) = enable {
        params["value"] = json!(if value { "1" } else { "0" });
        "config.set"
    } else {
        "config.get"
    };
    let r = rpc(p, profile, method, params)?;
    ensure!(
        r["scope"] == "session" && (r["value"] == "1" || r["value"] == "0"),
        "Unconfirmed session permissions"
    );
    Ok(r["value"] == "1")
}
