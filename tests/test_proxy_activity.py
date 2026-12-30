import json
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import proxy_activity as activity


class ProxyActivityTest(unittest.TestCase):
    def test_usage_prefers_verified_proxy_totals_and_filters_unrelated_sessions(self):
        with tempfile.TemporaryDirectory() as path:
            home = Path(path)
            db = sqlite3.connect(home / "state.db")
            db.executescript("""
                CREATE TABLE sessions(id, cwd, parent_session_id, session_key, end_reason, source,
                                      model, input_tokens, output_tokens, cache_read_tokens, actual_cost_usd);
                INSERT INTO sessions VALUES('a','/app',NULL,'x',NULL,'acp','local',0,0,0,NULL);
                INSERT INTO sessions VALUES('b','/app','a','y',NULL,'subagent','worker',1,2,3,0.01);
                INSERT INTO sessions VALUES('c','/app','a','z',NULL,'fork','unrelated',9,9,9,NULL);
                CREATE TABLE session_model_usage(session_id,model,input_tokens,output_tokens,task);
                INSERT INTO session_model_usage VALUES('a','local',10,20,'main');
            """)
            db.close()
            q = dict(profile="default", sid="a", root="/app", detail=True)
            local = activity.usage(q, home)
            self.assertEqual([m["model"] for m in local["children"]], ["worker"])
            self.assertEqual(local["models"][0]["input_tokens"], 10)
            remote = dict(id="a", model="cloud", input_tokens=42, output_tokens=18, cache_read_tokens=60,
                          cache_write_tokens=2, reasoning_tokens=5, actual_cost_usd=0, title="private")
            child = dict(parent_session_id="a", source="subagent", model="helper", title="private")
            replies = [{"session": remote}, {"data": [child, dict(child, parent_session_id="other")]},
                       {"providers": [{"slug": "cloud", "models": ["m"], "api_url": "private"}]}]
            with patch.object(activity, "configured_proxy", return_value=(urlsplit("https://unit.invalid"), "key")), \
                    patch.object(activity, "proxy_get", side_effect=replies) as get:
                self.assertEqual(activity.usage(dict(q, root="/other"), home), {})
                get.assert_not_called()
                report = activity.usage(q, home)
            self.assertEqual(report["source"], "proxy")
            self.assertEqual(report["sessionId"], "a")
            self.assertEqual(report["session"]["cache_read_tokens"], 60)
            self.assertEqual(report["session"]["actual_cost_usd"], 0)
            self.assertEqual(len(report["children"]), 1)
            self.assertNotIn("private", json.dumps(report))
            self.assertNotIn("local", json.dumps(report))
            with patch.object(activity, "configured_proxy", return_value=(urlsplit("https://unit.invalid"), "key")), \
                    patch.object(activity, "proxy_get", return_value={"session": dict(remote, id="other")}):
                self.assertEqual(activity.usage(q, home)["session"]["model"], "local")

    def test_public_update_skips_private_channels(self):
        rows = [dict(role="assistant", content="Checking files", reasoning="private"),
                dict(role="assistant", content="<think>private"),
                dict(role="assistant", content="private", display_kind="reasoning"),
                dict(role="tool", content="private")]
        self.assertEqual(activity.public_update(rows, ""), "Checking files")
        self.assertEqual(activity.public_update(rows[1:], ""), "")

    def test_live_summary_requires_the_latest_unique_prompt_and_omits_tool_data(self):
        prompt = dict(role="user", content="check", time=100000)
        start = dict(role="user", content="check", timestamp=100)
        rows = [start, dict(role="assistant", reasoning="private"),
                dict(role="tool", tool_name="terminal", timestamp=102, content="private")]
        result = activity.live_summary(prompt, rows)
        self.assertEqual(result, [{"kind": "think"}, {"kind": "execute", "title": "terminal", "time": 102000}])
        self.assertEqual(activity.live_summary(prompt, [start] + rows), [])
        self.assertEqual(activity.live_summary(prompt, rows + [dict(start, content="other")]), [])
        self.assertEqual(activity.live_summary(dict(prompt, time=200000), rows), [])
        self.assertEqual(activity.match_turns([prompt], rows), {})

    def test_local_gateway_history_on_selected_host_and_profile(self):
        with tempfile.TemporaryDirectory() as path:
            home = Path(path)
            profile = home / "profiles" / "dev"
            profile.mkdir(parents=True)
            db = sqlite3.connect(profile / "state.db")
            db.executescript("""
                CREATE TABLE sessions(id, parent_session_id, session_key, end_reason);
                INSERT INTO sessions VALUES('local', NULL, 'same', NULL);
                CREATE TABLE messages(id,session_id,role,timestamp,content,tool_name,
                                      tool_call_id,tool_calls,reasoning,reasoning_content);
                INSERT INTO messages VALUES
                (1,'local','user',100,'test',NULL,NULL,NULL,NULL,NULL),
                (2,'local','assistant',101,NULL,NULL,NULL,
                 '[{"id":"call","function":{"name":"terminal","arguments":{"command":"pwd"}}}]','private',NULL),
                (3,'local','tool',102,'{"output":"/project","exit_code":0}',NULL,'call',NULL,NULL,NULL),
                (4,'local','assistant',103,'done',NULL,NULL,NULL,NULL,NULL);
            """)
            db.close()
            chat = dict(profile="dev", sid="local", messages=[
                dict(role="user", time=100000, content="test"),
                dict(role="assistant", time=103000, content="done"),
            ])
            summary = activity.activity(chat, home)[0]
            self.assertEqual(summary["source"], "history")
            self.assertEqual([m["kind"] for m in summary["events"]], ["think", "execute"])
            self.assertNotIn("output", summary["events"][1])
            live = activity.activity(dict(chat, turn=0, live=True, messages=chat["messages"][:1]), home)
            self.assertEqual(summary["elapsedMs"], 3000)
            self.assertEqual(live[0], dict(time=summary["time"], source="history",
                                           events=summary["events"], update="done"))
            expanded = activity.activity(dict(chat, turn=0, live=True, liveDetails=True,
                                              messages=chat["messages"][:1]), home)
            self.assertEqual(expanded[0]["events"][0], {"kind": "think", "time": 101000})
            self.assertEqual(expanded[0]["events"][1]["input"], "pwd")
            self.assertEqual(expanded[0]["events"][1]["output"], "/project")
            self.assertNotIn("private", json.dumps(expanded))
            detail = activity.activity(dict(chat, turn=0), home)[0]
            self.assertEqual(detail["events"][1]["input"], "pwd")
            self.assertEqual(detail["events"][1]["output"], "/project")
            self.assertNotIn("private", json.dumps(detail))
            self.assertEqual(activity.activity(dict(chat, profile="default"), home), {})
            context = '\n\n[Hermes ADE] Project directory on the project host: "/repo".'
            with sqlite3.connect(profile / "state.db") as db:
                db.execute("UPDATE messages SET content=content || ? WHERE role='user'", (context,))
            db.close()
            self.assertEqual(activity.activity(dict(chat, context=context), home)[0], summary)
            self.assertEqual(activity.activity(dict(chat, context=context + "other"), home), {})

    def test_proxy_profile_url_precedence(self):
        with tempfile.TemporaryDirectory() as path:
            home = Path(path)
            (home / "config.yaml").write_text("gateway:\n  proxy_url: 'https://gateway.invalid'\n")
            (home / ".env").write_text("GATEWAY_PROXY_KEY=fixture\n")
            url, key = activity.configured_proxy(home)
            self.assertEqual((url.hostname, key), ("gateway.invalid", "fixture"))
            (home / ".env").write_text("GATEWAY_PROXY_URL=https://override.invalid\n")
            self.assertEqual(activity.configured_proxy(home)[0].hostname, "override.invalid")

    def test_only_verified_turns_and_public_metadata(self):
        local = [
            dict(role="user", content="repeat", time=100000),
            dict(role="assistant", content="done", time=104000),
            dict(role="user", content="repeat", time=200000),
            dict(role="assistant", content="done", time=204000),
        ]
        rows = [
            dict(role="user", content="repeat", timestamp=200.5),
            dict(role="assistant", reasoning="private", reasoning_content="private",
                 tool_calls=[{"id": "1", "function": {"name": "terminal", "arguments": "private"}}]),
            dict(role="tool", tool_name="terminal", tool_call_id="1", content="private", timestamp=202),
            dict(role="tool", tool_name="terminal", tool_call_id="1", content="private", timestamp=202),
            dict(role="assistant", content="done", timestamp=203),
        ]
        result = activity.match_turns(local, rows)
        self.assertEqual(result[2]["elapsedMs"], 2500)
        self.assertEqual(list(result), [2])
        self.assertEqual([e["kind"] for e in result[2]["events"]], ["think", "execute"])
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual(activity.match_turns(local, rows[:-1]), {})
        self.assertEqual(activity.match_turns(local, rows + rows), {})
        rows[0]["content"] = "other"
        self.assertEqual(activity.match_turns(local, rows), {})
        rows[0]["content"] = "repeat"
        rows[-1]["timestamp"] = 400
        rows[-1]["content"] = "other"
        self.assertEqual(activity.match_turns(local, rows), {})

    def test_expand_one_turn_in_order(self):
        local = [
            dict(role="user", content="first", time=100000),
            dict(role="assistant", content="done", time=103000),
            dict(role="user", content="next", time=110000),
            dict(role="assistant", content="done", time=113000),
        ]
        remote = [
            dict(role="user", content="first", timestamp=100),
            dict(role="assistant", reasoning_content="private", tool_calls=[
                dict(id="one", function=dict(name="terminal", arguments='{"command":"pwd"}')),
                dict(id="two", function=dict(name="read_file", arguments={"path": "demo.rs"})),
            ]),
            dict(role="tool", tool_call_id="one", timestamp=101,
                 content='{"output":"demo","exit_code":1,"error":"failed","duration_seconds":1.5}'),
            dict(role="tool", tool_call_id="two", timestamp=102, content='{"content":"fn demo() {}"}'),
            dict(role="assistant", content="done", timestamp=103),
            dict(role="user", content="next", timestamp=110),
            dict(role="tool", tool_name="terminal", timestamp=112, content="unrelated"),
            dict(role="assistant", content="done", timestamp=113),
        ]
        result = activity.match_turns(local, remote, 0)
        self.assertEqual(list(result), [0])
        thought, command, read = result[0]["events"]
        self.assertEqual(thought, {"kind": "think"})
        self.assertEqual(command, dict(kind="execute", title="terminal", time=101000, input="pwd",
                                       output="demo\nfailed", status="failed", exitCode=1, duration=1.5))
        self.assertEqual(read["input"], "demo.rs")
        self.assertEqual(read["output"], "fn demo() {}")
        self.assertNotIn("unrelated", json.dumps(result))

    def test_sensitive_command_keeps_only_safe_programs_and_status(self):
        command = "cd /project && hermes status | head; grep API_KEY .env; curl -H 'X: private' https://example.invalid"
        result = activity.tool_detail("terminal", {"command": command},
                                      {"output": "private\nunlabelled value", "exit_code": 0})
        self.assertEqual(result, {"protected": "file", "programs": ["cd", "hermes", "head", "grep", "curl"],
                                  "exitCode": 0})
        failed = activity.tool_detail("terminal", {"command": "echo $GATEWAY_PROXY_KEY"},
                                      {"output": "private", "exit_code": 2})
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["protected"], "credentials")
        self.assertNotIn("private", json.dumps(failed))

    def test_sensitive_details(self):
        for name, args in [
            ("terminal", {"command": "cat ~/.hermes/.env"}),
            ("terminal", {"command": "echo $GATEWAY_PROXY_KEY"}),
            ("write_file", {"path": ".env", "content": "private"}),
            ("session_search", {"calls": []}),
        ]:
            detail = activity.tool_detail(name, args, {"output": "private"})
            self.assertNotIn("private", json.dumps(detail))
        output = "ok\nAuthorization: Bearer private\n-----BEGIN PRIVATE KEY-----\nprivate"
        self.assertEqual(activity.tool_detail("terminal", {}, {"output": output})["output"],
                         "ok\n[redacted]\n[redacted]")
        self.assertNotIn("private", activity.display({"nested": [{"reasoning": {"text": "private"}}]}))

    def test_reset_chain_excludes_unrelated_sessions(self):
        with tempfile.TemporaryDirectory() as path:
            home = Path(path)
            db = sqlite3.connect(home / "state.db")
            db.execute("CREATE TABLE sessions(id, parent_session_id, session_key, end_reason)")
            db.executemany("INSERT INTO sessions VALUES(?,?,?,?)", [
                ("first", None, "shared", "session_reset"),
                ("second", "first", "shared", None),
                ("different", "first", "unrelated", None),
                ("branch", "second", "shared", None),
            ])
            db.commit()
            db.close()
            self.assertEqual(activity.session_ids(home, "first"), ["first", "second"])

    def test_tool_categories(self):
        for name, expected in [("read_file", "read"), ("patch", "edit"), ("write_file", "edit"),
                               ("web_search", "search"), ("execute_code", "execute"), ("mcp_demo", "other")]:
            self.assertEqual(activity.tool_kind(name), expected)

    def test_only_https_or_private_proxy(self):
        for url in ("http://100.64.1.2:8642", "http://localhost:8642", "https://example.invalid"):
            self.assertTrue(activity.trusted_origin(urlsplit(url)))
        for url in ("http://100.128.0.1", "http://example.invalid", "https://user@example.invalid", "file:///etc"):
            self.assertFalse(activity.trusted_origin(urlsplit(url)))
