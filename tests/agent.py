"""Small ACP peer for a deterministic approval, without a model call."""
import json
import os
import sys
import time


def emit(**message):
    if os.getenv("ADE_TEST_HOST_USAGE") and "usage" in message.get("result", {}):
        message["result"]["usage"] = {"totalTokens": 0}
    print(json.dumps(dict(jsonrpc="2.0", **message)))


def options(model):
    return [{"id": "model", "currentValue": model, "options": [
        {"value": "first", "name": "First"}, {"value": "second", "name": "Second"}
    ]}]


for line in sys.stdin:
    request = json.loads(line)
    method = request.get("method")
    rid = request.get("id")
    if method == "initialize":
        assert request["params"]["clientCapabilities"]["elicitation"]["form"] == {}
        emit(id=rid, result={"protocolVersion": 1})
    elif method == "session/new":
        assert request["params"]["cwd"] == os.getcwd()
        emit(id=rid, result={"sessionId": "demo", "configOptions": options("first")})
    elif method == "session/list":
        if os.path.exists(os.path.join(os.environ["ADE_HOME"], "restore")):
            emit(id=rid, result={"sessions":[{"cwd":os.getcwd(),"sessionId":"demo"}]})
            continue
        emit(id=rid,result={"sessions":[
            {"cwd":os.getcwd(),"sessionId":"matching"},
            {"cwd":os.getcwd()+"-other","sessionId":"wrong"},
        ]})
    elif method == "session/load":
        assert request["params"]["cwd"] == os.getcwd()
        if request["params"]["sessionId"] == "demo":
            with open(os.path.join(os.environ["ADE_HOME"], "loads"), "a") as log:
                log.write("load\n")
            # A truncated replay must not replace ADE's saved conversation.
            emit(method="session/update", params={"sessionId":"demo","update":{
                "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Partial replay"},
            }})
            emit(id=rid, result={"configOptions": options("first")})
            continue
        assert request["params"]["sessionId"] == "matching"
        emit(method="session/update",params={"sessionId":"matching","update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Earlier turn"},
        }})
        emit(id=99,method="session/request_permission",params={
            "sessionId":"matching","toolCall":{"title":"Review"},
            "options":[{"optionId":"deny","name":"Deny"}],
        })
        emit(id=rid,result={})
    elif method == "session/set_config_option":
        assert prompt is None, "Model change must wait for completion"
        emit(id=rid, result={"configOptions": options(request["params"]["value"])})
    elif method == "session/prompt":
        prompt = rid
        text = request["params"]["prompt"][0]["text"]
        blocks = request["params"]["prompt"]
        if not text.startswith("/"):
            assert len(blocks) == 2
            assert json.dumps(os.getcwd(), ensure_ascii=False) in blocks[1]["text"]
        if text == "Drop connection":
            sys.exit(0)
        if text == "Ask about export":
            single = {"type": "string", "enum": ["Markdown (Recommended)", "PDF", "JSON"]}
            for index, (question, schema, expected) in enumerate([
                ("Export format?", single, "PDF"),
                ("Include which files?", {"type": "array", "items": single}, ["PDF", "JSON"]),
                ("Alternative format?", single, "HTML with links"),
                ("Any notes?", {"type": "string"}, "For the team"),
                ("Anything else?", single, None),
            ]):
                emit(id=f"form-{index}", method="elicitation/create", params={
                    "sessionId": "demo", "mode": "form", "message": question,
                    "requestedSchema": {"type": "object", "properties": {"answer": schema}, "required": ["answer"]},
                })
                reply = json.loads(next(sys.stdin))
                assert reply["id"] == f"form-{index}"
                assert reply["result"] == ({"action": "decline"} if expected is None else
                                           {"action": "accept", "content": {"answer": expected}})
            emit(method="session/update", params={"sessionId": "demo", "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Export confirmed"},
            }})
            emit(id=prompt, result={"stopReason": "end_turn"})
            prompt = None
            continue
        if text == "Review changes":
            while not os.path.exists(os.path.join(os.environ["ADE_HOME"], "waiting")):
                time.sleep(0.05)
        if text == "Simulate error":
            emit(id=prompt, error={"code": -1, "message": "Test failure"})
            prompt = None
            continue
        if text in ("Text only", "Queue one", "Queue two"):
            answer = "Only an answer"
            if text == "Text only":
                answer += ("\n\n## Build report\n\n| Target | Result |\n| --- | ---: |\n| Desktop | Passed |\n"
                           "\n> See [the docs](https://example.invalid/docs) and `demo.rs`.\n\n"
                           "Check SECURITY.md, docs/NOTES.md and [SECURITY.md](https://example.invalid/security).\n\n"
                           "Review Dockerfile, buildtool, .env.local, schema.graphql:12, `src/new file.txt`, "
                           "\"src/guía rápida.md\", config.dev and src/fixture.unusual.\n\n"
                           f"Location: `{os.getcwd()}/src/fixture.unusual#L4`.\n\n"
                           "Visit https://config.dev, docs.rs, react.dev/learn, localhost:3000 "
                           "or [Dockerfile](https://example.invalid/Dockerfile).\n\n"
                           "Leave `npm run build`, `object.method()`, `../other.txt` and test@example.com alone.\n\n"
                           "```rust\nfn demo() {}\n```\n\n[unsafe](javascript:alert(1)) <script>alert(1)</script>")
            emit(method="session/update",params={"sessionId":"demo","update":{
                "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":answer},
            }})
            total = {"Text only": 1675, "Queue one": 1450, "Queue two": 1530}[text]
            emit(id=prompt, result={"stopReason": "end_turn", "usage": {"totalTokens": total}})
            prompt = None
            continue
        emit(method="session/update",params={"sessionId":"demo","update":{
            "sessionUpdate":"agent_thought_chunk","content":{"text":"private test content"}
        }})
        for phase, event in [
            ("thinking", {"sessionUpdate":"agent_thought_chunk","content":{"text":"private test content"}}),
            ("tool", {"sessionUpdate":"tool_call","toolCallId":"read","kind":"read","title":"Inspect files"}),
        ]:
            emit(method="session/update", params={"sessionId":"demo","update":event})
            while not os.path.exists(os.path.join(os.environ["ADE_HOME"],phase)):
                time.sleep(0.05)
        emit(method="session/update", params={"sessionId":"demo","update":{
            "sessionUpdate":"tool_call_update","toolCallId":"read","status":"completed",
            "content":[{"type":"content","content":{"type":"text","text":"File summary"}}],
        }})
        for name, kind in [("terminal: truncated…","execute"),("patch: demo.rs","edit"),("todo","other"),
                           ("web_search: fixture", "other")]:
            emit(method="session/update", params={"sessionId":"demo","update":{
                "sessionUpdate":"tool_call","toolCallId":name,"kind":kind,"title":name,
                **({"content":[{"type":"content","content":{"type":"text","text":"$ pwd"}}]} if kind=="execute" else {}),
            }})
            emit(method="session/update", params={"sessionId":"demo","update":{
                "sessionUpdate":"tool_call_update","toolCallId":name,"status":"failed" if kind=="edit" else "completed",
                **({"content":[{"type":"content","content":{"type":"text","text":os.getcwd()}}]} if kind=="execute" else {}),
            }})
        emit(id=83, method="session/request_permission", params={
            "sessionId": "demo", "toolCall": {"title": "Read file", "rawInput": {"path": "demo.rs"}},
            "options": [{"optionId": "yes", "name": "Allow once"}],
        })
    elif rid == 83:
        assert request["result"]["outcome"]["optionId"] == "yes"
        emit(method="session/update", params={"sessionId": "demo", "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "**Done**"},
        }})
        emit(id=prompt, result={"stopReason": "end_turn", "usage": {"totalTokens": 1200}})
        prompt = None
