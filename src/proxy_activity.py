"""Recover missing activity on the same host and profile as Hermes ACP."""
import http.client
import ipaddress
import json
import os
import re
import shlex
import sqlite3
import sys
import time
from pathlib import Path
from urllib.parse import urlencode, urlsplit


def session_ids(home, sid):
    # /new rotates the proxy's session ID without changing ADE's ACP handle.
    db = sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True, timeout=1)
    try:
        rows = db.execute("""
            WITH RECURSIVE chain(id, session_key, end_reason) AS (
                SELECT id, session_key, end_reason FROM sessions WHERE id=?
                UNION
                SELECT s.id, s.session_key, s.end_reason FROM sessions s JOIN chain c
                ON c.end_reason='session_reset' AND s.parent_session_id=c.id
                   AND s.session_key=c.session_key
            ) SELECT id FROM chain
        """, (sid,))
        return [x for x, in rows if re.fullmatch(r"[\w-]{1,160}", x)]
    finally:
        db.close()


def tool_kind(name):
    if name in ("terminal", "execute_code", "process", "process_manage"):
        return "execute"
    if name in ("patch", "write_file", "edit_file", "apply_patch", "skill_manage"):
        return "edit"
    if name in ("web_search", "search_files", "tool_search", "session_search"):
        return "search"
    if name in ("read_file", "web_extract", "skill_view", "skills_list", "browser_snapshot", "vision_analyze"):
        return "read"
    return "other"


SENSITIVE = re.compile(
    r"(?i)(?:password|passwd|secret|api[_ -]?key|token\b|authorization|set-cookie|cookie:|"
    r"bearer\s|private[_ -]?key|reasoning(?:_content)?\b|system_prompt|GATEWAY_PROXY_|"
    r"sk-[\w-]{16,}|gh[pousr]_\w{20,}|https?://[^/\s]+:[^/\s]+@)"
)
PRIVATE_PATH = re.compile(
    r"(?i)(?:^|[/\s'\"])(?:\.env\b|\.ssh/|\.aws/|\.netrc\b|credentials\b|auth\.json|"
    r"state\.db|\.hermes-ade/(?:state|endpoint)\.json|id_rsa\b)"
)


def display(value):
    if value is None:
        return ""
    # Remove entire sensitive subtrees before formatting multiline tool data.
    def filtered(item):
        if isinstance(item, dict):
            return {k: filtered(v) for k, v in item.items() if not SENSITIVE.search(k)}
        if isinstance(item, list):
            return [filtered(v) for v in item]
        return item

    text = value if isinstance(value, str) else json.dumps(filtered(value), ensure_ascii=False, indent=2)
    text = re.sub(r"-----BEGIN [^\n]*PRIVATE KEY-----.*?(?:-----END [^\n]*PRIVATE KEY-----|\Z)",
                  "[redacted]", text, flags=re.S)
    return "\n".join("[redacted]" if SENSITIVE.search(line) else line for line in text.splitlines())


def decoded(value):
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            pass
    return value


def safe_programs(command):
    # A pipeline has one combined output. Don't guess which lines or
    # arguments are safe to reveal. Only return known program names.
    known = {"cd", "hermes", "cat", "head", "tail", "grep", "rg", "curl", "sed", "awk",
             "git", "ls", "python", "python3", "node", "wc", "find", "jq", "env", "printenv"}
    words = shlex.shlex(command, posix=True, punctuation_chars=";&|")
    words.whitespace_split = True
    programs = []
    start = True
    try:
        for word in words:
            if start and word in known and word not in programs:
                programs.append(word)
            start = word in (";", "&&", "||", "|", "&")
    except ValueError:
        return []
    return programs


def tool_detail(name, arguments, result):
    args, data = decoded(arguments), decoded(result)
    if isinstance(args, dict) and isinstance(args.get("calls"), list):
        calls = [c for c in args["calls"] if isinstance(c, dict) and c.get("name") == name]
        if len(calls) == 1:
            args = decoded(calls[0].get("arguments", {}))
    detail = {}
    if isinstance(data, dict):
        code = data.get("exit_code")
        if type(code) is int:
            detail["exitCode"] = code
        if (code or data.get("success") is False or data.get("error")
                or data.get("not_found") or data.get("status") == "failed"):
            detail["status"] = "failed"
        duration = data.get("duration_seconds")
        if type(duration) in (int, float) and 0 <= duration < 86400:
            detail["duration"] = duration
    private_file = PRIVATE_PATH.search(str(args))
    if name == "terminal":
        command = args.get("command") if isinstance(args, dict) else args
        if isinstance(command, str) and (private_file or SENSITIVE.search(command)):
            return {**detail, "protected": "file" if private_file else "credentials",
                    "programs": safe_programs(command)}
    if private_file or name == "manage_connections":
        return {**detail, "protected": "file" if private_file else "credentials"}
    if name == "session_search":
        return {"input": display(data.get("query")) if isinstance(data, dict) else "", "output": "[redacted]"}
    if isinstance(args, dict):
        if name == "terminal":
            args = args.get("command", args)
        elif name == "execute_code":
            args = args.get("code", args)
        elif name == "read_file" and "path" in args:
            args = " · ".join([str(args["path"])] + [
                f"{k}={args[k]}" for k in ("offset", "limit") if k in args
            ])
        elif name == "write_file" and "path" in args and "content" in args:
            args = f"{args['path']}\n{args['content']}"
        elif name == "web_search":
            args = args.get("query", args)
        elif name == "search_files" and "pattern" in args:
            args = " · ".join(str(args[k]) for k in ("pattern", "path", "target", "file_glob") if k in args)
    detail["input"] = display(args)
    if "[redacted]" in detail["input"] and name != "write_file":
        return {**detail, "output": "[redacted]"}
    if isinstance(data, dict):
        if "output" in data:
            data = "\n".join(display(data.get(k)) for k in ("output", "error") if data.get(k))
        elif name in ("read_file", "skill_view") and data.get("content") is not None:
            data = data["content"]
        elif name == "search_files" and data.get("matches_text"):
            data = data["matches_text"]
        elif name == "delegate_task":
            data = {k: data[k] for k in ("status", "count", "goals", "note", "error") if k in data}
        elif name == "vision_analyze" and data.get("analysis"):
            data = data["analysis"]
        elif name == "tool_search":
            data = data.get("results", data.get("tools", []))
        elif data.get("error"):
            data = data["error"]
    detail["output"] = display(data)
    return detail


def events(rows, details=False):
    seen = set()
    calls = {}
    for row in rows:
        if row["role"] == "assistant":
            if row.get("reasoning") or row.get("reasoning_content"):
                phase = {"kind": "think"}
                if isinstance(row.get("timestamp"), (int, float)):
                    phase["time"] = int(row["timestamp"] * 1000)
                yield phase
            for item in row.get("tool_calls") or []:
                if isinstance(item, dict):
                    for key in ("id", "call_id"):
                        if item.get(key):
                            calls[item[key]] = item.get("function") or {}
        if row["role"] != "tool":
            continue
        call = row.get("tool_call_id")
        if call and call in seen:
            continue
        seen.add(call)
        function = calls.get(call, {})
        name = row.get("tool_name") or function.get("name") or "tool"
        if not re.fullmatch(r"[\w.:-]{1,128}", name):
            name = "tool"
        event = {"kind": tool_kind(name), "title": name, "time": int(row["timestamp"] * 1000)}
        if details:
            event.update(tool_detail(name, function.get("arguments"), row.get("content")))
        yield event


def live_rows(prompt, rows):
    # No reply to verify yet: only the latest unique prompt can match.
    # Polls get metadata; an explicit expansion uses the history filters.
    starts = [i for i, m in enumerate(rows) if m["role"] == "user"]
    matches = [i for i in starts if rows[i]["content"] == prompt["content"]
               and abs(rows[i]["timestamp"] * 1000 - prompt["time"]) <= 10000]
    if len(matches) != 1 or matches[0] != starts[-1]:
        return []
    return rows[starts[-1] + 1:]


def live_summary(prompt, rows, details=False):
    return list(events(live_rows(prompt, rows), details))


def public_update(rows, key):
    # Only the public assistant channel. Never render reasoning, tool arguments
    # or a partially closed reasoning tag as an interim message.
    for row in reversed(rows):
        text = row.get("content")
        if (row.get("role") != "assistant" or row.get("display_kind") not in (None, "", "text")
                or not isinstance(text, str) or not text.strip()
                or re.search(r"<\s*/?\s*(?:think(?:ing)?|analysis|reasoning|scratchpad)\b", text, re.I)):
            continue
        if key:
            text = text.replace(key, "[redacted]")
        return display(text)[:3000]
    return ""


def match_turns(local, remote, turn=None):
    starts = [i for i, m in enumerate(remote) if m["role"] == "user"]
    turns = {}
    for i, prompt in enumerate(local[:-1]):
        if turn is not None and i != turn:
            continue
        reply = local[i + 1]
        if prompt["role"] != "user" or reply["role"] != "assistant":
            continue
        matches = [j for j, start in enumerate(starts)
                   if abs(remote[start]["timestamp"] * 1000 - prompt["time"]) <= 10000
                   and remote[start]["content"] == prompt["content"]]
        if len(matches) != 1:
            continue
        j = matches[0]
        rows = remote[starts[j] + 1:starts[j + 1] if j + 1 < len(starts) else len(remote)]
        while rows and rows[-1]["role"] != "assistant":
            rows.pop()
        if not rows or not rows[-1].get("content") or rows[-1].get("tool_calls"):
            continue
        # The proxy can insert separators or normalize text while streaming.
        # Require the same reply or a matching completion time as well.
        if (abs(rows[-1]["timestamp"] * 1000 - reply["time"]) > 10000
                and "".join(m.get("content") or "" for m in rows if m["role"] == "assistant").strip()
                != reply["content"].strip()):
            continue
        turns[i] = {"time": prompt["time"], "events": list(events(rows, turn is not None))}
        elapsed = rows[-1]["timestamp"] - remote[starts[j]]["timestamp"]
        if elapsed > 0:
            turns[i]["elapsedMs"] = round(elapsed * 1000)
    return turns


def transcript(url, key, sid, deadline, details):
    query = {"order": "latest", "limit": 200, "inline_images": "false", "include_compacted": "true"}
    if not details:
        query["tool_preview_chars"] = 1
    rows = []
    for _ in range(4):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        client = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        conn = client(url.hostname, url.port, timeout=min(5, remaining))
        try:
            path = f"{url.path.rstrip('/')}/api/sessions/{sid}/messages?{urlencode(query)}"
            conn.request("GET", path, headers={"Authorization": "Bearer " + key})
            response = conn.getresponse()
            if response.status != 200:
                break
            page = json.loads(response.read(8 * 1024 * 1024))
        finally:
            conn.close()
        if page.get("session_id") != sid:
            break
        rows[:0] = [m for m in page["data"] if m.get("session_id") == sid]
        cursor = page.get("pagination", {}).get("next_cursor")
        if not cursor or (not details and any(m["role"] == "user" for m in rows) and remaining < 5):
            break
        query["before_cursor"] = cursor
    return rows


def trusted_origin(url):
    if not url.hostname or url.username or url.query or url.fragment:
        return False
    if url.scheme == "https":
        return True
    if url.scheme != "http":
        return False
    if url.hostname == "localhost":
        return True
    try:
        address = ipaddress.ip_address(url.hostname)
        return address.is_loopback or address in ipaddress.ip_network("100.64.0.0/10")
    except ValueError:
        return False


def local_history(home, sid, details):
    db = sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True, timeout=1)
    try:
        db.row_factory = sqlite3.Row
        kind = "display_kind" if any(r[1] == "display_kind" for r in db.execute("PRAGMA table_info(messages)")) else "NULL"
        rows = db.execute(f"""
            SELECT role, timestamp, tool_name, tool_call_id, {kind} AS display_kind,
                CASE WHEN role != 'tool' OR ? THEN content END AS content,
                tool_calls,
                (coalesce(reasoning, '') != '' OR coalesce(reasoning_content, '') != '') AS reasoning
            FROM messages WHERE session_id=? ORDER BY id DESC LIMIT 2000
        """, (details, sid))
        result = [dict(m) for m in rows]
        for m in result:
            m["tool_calls"] = decoded(m["tool_calls"])
        return result[::-1]
    finally:
        db.close()


def configured_proxy(home):
    env = {}
    if (home / ".env").is_file():
        for line in (home / ".env").read_text().splitlines():
            name, _, value = line.partition("=")
            if name.strip() in ("GATEWAY_PROXY_URL", "GATEWAY_PROXY_KEY"):
                env[name.strip()] = value.strip().strip("'\"")
    # Hermes also accepts a scalar gateway.proxy_url in config.yaml. Do not
    # interpret arbitrary YAML or import code from the project directory.
    if not env.get("GATEWAY_PROXY_URL") and (home / "config.yaml").is_file():
        gateway = False
        for line in (home / "config.yaml").read_text().splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            if not line[0].isspace():
                gateway = line.split("#", 1)[0].strip() == "gateway:"
            elif gateway and line.lstrip().startswith("proxy_url:"):
                env["GATEWAY_PROXY_URL"] = line.split(":", 1)[1].split(" #", 1)[0].strip().strip("'\"")
                break
    return urlsplit(env.get("GATEWAY_PROXY_URL", "")), env.get("GATEWAY_PROXY_KEY")


def profile_home(chat, home):
    home = home or Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
    profile = chat["profile"]
    if not chat.get("sid") or not re.fullmatch(r"[\w-]+", profile):
        return None
    if profile != "default":
        home = home / "profiles" / profile
    return home if (home / "state.db").is_file() else None


def proxy_get(url, key, path):
    client = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    conn = client(url.hostname, url.port, timeout=10 if path.startswith("/api/model/") else 4)
    try:
        conn.request("GET", url.path.rstrip("/") + path, headers={"Authorization": "Bearer " + key})
        response = conn.getresponse()
        if response.status == 200:
            payload = json.loads(response.read(4 * 1024 * 1024))
            if isinstance(payload, dict):
                return payload
    except (OSError, http.client.HTTPException, ValueError):
        pass
    finally:
        conn.close()
    return {}


COUNTERS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens",
            "api_call_count", "tool_call_count", "estimated_cost_usd", "actual_cost_usd")


def metrics(row):
    data = {k: row[k] for k in COUNTERS if type(row.get(k)) in (int, float) and 0 <= row[k] < 1e18}
    for k in ("model", "billing_provider", "task"):
        if isinstance(row.get(k), str) and not SENSITIVE.search(row[k]):
            data[k] = row[k][:200]
    return data


def usage(chat, home=None):
    home = profile_home(chat, home)
    if not home:
        return {}
    ids = session_ids(home, chat["sid"])
    if not ids or ids[0] != chat["sid"]:
        return {}
    sid = ids[-1]
    db = sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True, timeout=1)
    db.row_factory = sqlite3.Row
    try:
        def rows(table, where, args):
            available = {r[1] for r in db.execute(f"PRAGMA table_info({table})")}
            fields = [k for k in (*COUNTERS, "model", "billing_provider", "task") if k in available]
            if not fields:
                return []
            query = f"SELECT {','.join(fields)} FROM {table} WHERE {where} LIMIT 201"
            return [metrics(dict(row)) for row in db.execute(query, args)]

        session = rows("sessions", "id=? AND cwd=?", (sid, chat["root"]))
        if not session:
            return {}
        result = {"source": "local", "session": session[0], "sessionId": sid}
        if chat.get("detail"):
            result["models"] = rows("session_model_usage", "session_id=?", (sid,))
            children = rows("sessions", "parent_session_id=? AND source='subagent'", (sid,))
            result["children"] = children[:200]
            result["partial"] = len(children) > 200
    finally:
        db.close()
    url, key = configured_proxy(home)
    if not key or not trusted_origin(url):
        return result
    remote = proxy_get(url, key, f"/api/sessions/{sid}").get("session")
    if not isinstance(remote, dict) or remote.get("id") != sid:
        result["proxyUnavailable"] = True
        return result
    # Never add a forwarded request to its local mirror or attribute global usage to it.
    result = {"source": "proxy", "session": metrics(remote), "sessionId": sid}
    if chat.get("detail"):
        page = proxy_get(url, key, "/api/sessions?source=subagent&include_children=true&limit=200")
        if isinstance(page.get("data"), list):
            result["children"] = [metrics(r) for r in page["data"] if isinstance(r, dict)
                                  and r.get("parent_session_id") == sid and r.get("source") == "subagent"]
            result["partial"] = bool(page.get("has_more"))
        catalog = proxy_get(url, key, "/api/model/options?include_unconfigured=false")
        if isinstance(catalog.get("providers"), list):
            result["providers"] = [{k: p[k] for k in ("slug", "name", "models", "usage", "limit") if k in p}
                                   for p in catalog["providers"] if isinstance(p, dict)]
    return result


def activity(chat, home=None):
    turn = chat.get("turn")
    home = profile_home(chat, home)
    if not home:
        return {}
    url, key = configured_proxy(home)
    # Only the configured origin. No redirects, external proxy or browser credentials.
    proxy = bool(key and trusted_origin(url))
    result = {}
    live = chat.get("live", False)
    details = turn is not None and (not live or chat.get("liveDetails", False))
    deadline = time.monotonic() + (4 if live else 12)
    sessions = session_ids(home, chat["sid"])
    for sid in reversed(sessions[-1:] if live else sessions[-8:]):
        try:
            rows = (transcript(url, key, sid, deadline, details) if proxy
                    else local_history(home, sid, details))
        except (OSError, http.client.HTTPException, ValueError, sqlite3.Error):
            continue
        if chat.get("context"):
            for row in rows:
                if row["role"] == "user" and isinstance(row.get("content"), str):
                    row["content"] = row["content"].removesuffix(chat["context"])
        if live:
            prompt = chat["messages"][turn]
            current = live_rows(prompt, rows)
            matches = {turn: {"time": prompt["time"], "events": list(events(current, details)),
                              "update": public_update(current, key)}}
        else:
            matches = match_turns(chat["messages"], rows, turn)
        for match in matches.values():
            match["source"] = "proxy" if proxy else "history"
        if key and turn is not None and turn in matches:
            for event in matches[turn]["events"]:
                for field in ("input", "output"):
                    if field in event:
                        event[field] = event[field].replace(key, "[redacted]")
        result.update(matches)
        if turn is not None and turn in result:
            break
    return result


if __name__ == "__main__":
    request = json.load(sys.stdin)
    print(json.dumps(usage(request) if request.get("usage") else activity(request)))
