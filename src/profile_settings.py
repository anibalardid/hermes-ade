"""Hermes runtime adapter. Only explicitly listed settings cross the desktop bridge."""
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

FLAGS = {"memory.memory_enabled", "memory.user_profile_enabled", "stt.enabled",
         "stt.streaming", "voice.auto_tts", "voice.beep_enabled", "voice.barge_in",
         "voice.concise_responses"}
FIELDS = {"model.provider", "model.default", "agent.reasoning_effort", "display.personality",
          "agent.coding_instructions", "agent.system_prompt", "tts.provider", "stt.provider", "stt.language",
          "voice.instructions", "voice.input_device", "voice.output_device"}
VOICE = {"voice", "voice_id", "model", "model_id", "language", "instructions", "initial_prompt"}
PROVIDERS = {"tts": "edge elevenlabs openai gemini xai mistral minimax kittentts neutts piper deepinfra",
             "stt": "local groq openai mistral xai elevenlabs deepinfra gemini"}
FILES = ("SOUL.md", "AGENTS.md", "memories/MEMORY.md", "memories/USER.md")


def fields(config):
    keys = FLAGS | FIELDS
    choices = {}
    for section, providers in PROVIDERS.items():
        choices[section] = []
        for provider in providers.split():
            block = config.get(section, {}).get(provider)
            if not isinstance(block, dict):
                continue
            choices[section].append(provider)
            keys.update(f"{section}.{provider}.{key}" for key in VOICE.intersection(block))
    values = {}
    for key in sorted(keys):
        value = config
        for part in key.split("."):
            value = value.get(part) if isinstance(value, dict) else None
        if key in FLAGS:
            values[key] = value is True
        elif key in ("voice.input_device", "voice.output_device") and type(value) is int:
            values[key] = str(value)
        else:
            values[key] = value if isinstance(value, str) else ""
    return values, choices


def read_file(home, name):
    if name not in FILES:
        return {"error": "file"}
    path = home / name
    if path.resolve() != path or not path.is_file() or path.stat().st_size > 256 * 1024:
        return {"error": "file"}
    return {"text": path.read_text(encoding="utf-8")}


def speak(text):
    from tools.tts_tool import text_to_speech_tool
    if not text.strip() or len(text) > 32000:
        return {"error": "length"}
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory).resolve()
        reply = json.loads(text_to_speech_tool(text, output_path=str(root / "reply.mp3")))
        if not reply.get("success"):
            return {"error": "speech"}
        clips = []
        remaining = 12 * 1024 * 1024
        for item in reply.get("file_paths") or [reply["file_path"]]:
            path = Path(item).resolve(strict=True)
            mime = {".mp3": "mpeg", ".wav": "wav", ".ogg": "ogg", ".m4a": "mp4",
                    ".opus": "ogg", ".flac": "flac"}.get(path.suffix.lower())
            if not mime or path.parent != root or not path.is_file() or path.stat().st_size > remaining:
                return {"error": "speech"}
            data = path.read_bytes()
            remaining -= len(data)
            clips.append(f"data:audio/{mime};base64," + base64.b64encode(data).decode())
        return {"clips": clips}


def audio_devices():
    try:
        import sounddevice
        devices = sounddevice.query_devices()
        return {kind: [d["name"] for d in devices if d[f"max_{kind}_channels"]]
                for kind in ("input", "output")}
    except (ImportError, OSError, RuntimeError):
        pass
    if sys.platform == "darwin":
        try:
            raw = subprocess.check_output(["/usr/sbin/system_profiler", "SPAudioDataType", "-json"], timeout=5)
            groups = json.loads(raw)["SPAudioDataType"]
            return {kind: [d["_name"] for g in groups for d in g.get("_items", [])
                           if d.get("coreaudio_device_" + kind)]
                    for kind in ("input", "output")}
        except (OSError, subprocess.SubprocessError, KeyError, ValueError):
            pass
    return {}


def inventory(config):
    from hermes_cli.auth import _load_auth_store, read_credential_pool
    from hermes_cli.config import load_env_file
    from hermes_cli.inventory import build_models_payload, load_picker_context
    from hermes_constants import get_default_hermes_root
    ctx = load_picker_context(config=config)

    def catalog(explicit):
        result = build_models_payload(ctx, explicit_only=explicit, picker_hints=True, for_picker=True,
                                      non_blocking_catalogs=True, probe_custom_providers=False)
        return {p["slug"]: p for p in result["providers"] if p.get("authenticated") is not False}

    rows = catalog(True)
    # Hermes checks env: entries against the active profile's .env, even for
    # credentials its merged pool inherited from the default profile.
    owned = _load_auth_store().get("credential_pool", {})
    shared = {provider: entries for provider, entries in read_credential_pool().items()
              if provider not in rows and not owned.get(provider) and entries}
    if shared:
        root_env = load_env_file(get_default_hermes_root() / ".env")
        inherited = {provider for provider, entries in shared.items()
                     if any(source.startswith("env:") and root_env.get(source[4:])
                            for source in (str(e.get("source")) for e in entries if isinstance(e, dict)))}
        if inherited:
            rows.update({k: p for k, p in catalog(False).items() if k in inherited and p.get("authenticated")})
    return rows


def credentials(rows, change=None):
    from hermes_cli.auth import _load_auth_store, _pool_entry_is_explicit, read_credential_pool
    from hermes_cli.auth_commands import load_pool, release_removed_source
    # Include saved pools even when discovery has no models or a login has expired.
    merged = read_credential_pool()
    providers = set(rows) | {k for k, entries in merged.items()
                             if any(_pool_entry_is_explicit(e) for e in entries)}
    result = []
    for provider in sorted(providers):
        if change and provider != change.get("provider"):
            continue
        pool = load_pool(provider)
        owned = {row.get("id") for row in
                 _load_auth_store().get("credential_pool", {}).get(provider, [])}
        entries = pool.entries()
        if not entries and provider in rows:
            result.append(dict(provider=provider, method="external", removable=False))
        for index, entry in enumerate(entries, 1):
            borrowed = entry.id in getattr(pool, "_borrowed_root_ids", ())
            local = entry.id in owned and not borrowed
            if change:
                if not local or change.get("credential") != entry.id or change.get("confirmed") is not True:
                    continue
                if change["action"] == "prefer":
                    return {} if pool.move_entry(entry.id, 0) else {"error": "conflict"}
                removed = pool.remove_index(index)
                if removed is None:
                    return {"error": "conflict"}
                release_removed_source(provider, removed)
                return {}
            # Never export account names, tokens, source paths or credential labels.
            result.append(dict(provider=provider, id=entry.id, position=index, count=len(entries),
                               method="oauth" if entry.auth_type == "oauth" else "api-key",
                               inherited=borrowed or (not owned and any(
                                   r.get("id") == entry.id for r in merged.get(provider, []))),
                               removable=local))
    return {"error": "conflict"} if change else result


def handle(q):
    from hermes_cli import profiles
    from hermes_constants import get_hermes_home, VALID_REASONING_EFFORTS
    action = q["action"]
    if action == "list":
        from hermes_cli.gateway_connections import local_machine_display_name
        machine = local_machine_display_name()
        return {"profiles": [{"id": p.name, "name": p.display_name or getattr(p, "bot_title", "")
                              or (machine if p.name == "default" else ""), "model": p.model, "provider": p.provider}
                             for p in profiles.list_profiles(lazy_skill_count=True)]}
    name = q["profile"]
    if name not in profiles.list_profile_names():
        return {"error": "profile"}
    if action == "rename":
        if not q["name"].strip() or not q["name"].isprintable():
            return {"error": "name"}
        return {"name": profiles.set_profile_display_name(name, q["name"])}
    home = profiles.get_profile_dir(name).resolve(strict=True)
    os.environ["HERMES_HOME"] = str(home)
    if get_hermes_home().resolve() != home:
        return {"error": "profile"}
    if action == "file":
        return read_file(home, q["file"])
    from hermes_cli.config_store import ConfigStore
    store = ConfigStore.active()
    if store.config_path.parent.resolve() != home:
        return {"error": "profile"}
    version = store.cas_version()
    config = store.read(backup=False)
    # A new or legacy profile may still use the single-string model shorthand.
    if not isinstance(config.get("model"), dict):
        config = {**config, "model": {"default": config.get("model") or ""}}
    if action in ("remove", "prefer"):
        return credentials(inventory(config), q)
    if action == "speak":
        from hermes_cli.config import load_env
        for key, value in load_env().items():
            if key.endswith(("_API_KEY", "_TOKEN", "_BASE_URL")):
                os.environ[key] = value
        return speak(q["text"])
    values, choices = fields(config)
    from hermes_cli.personality import available_personalities, render_personality_prompt
    personalities = available_personalities(config)
    efforts = ["", "none", *VALID_REASONING_EFFORTS]
    if action == "read":
        from hermes_cli.auth import PROVIDER_REGISTRY
        from hermes_cli.auth_commands import _OAUTH_CAPABLE_PROVIDERS
        from hermes_cli.models import static_catalog
        page = q.get("page")
        if page == "voice":
            choices.update(audio_devices())
        rows = inventory(config) if page in (None, "model", "connect") else {}
        connections = credentials(rows) if page in (None, "connect") else []
        labels = {k: p.name for k, p in PROVIDER_REGISTRY.items()}
        labels.update({k: p.get("name") or k for k, p in rows.items()})
        providers = sorted(set(labels) | {c["provider"] for c in connections})
        models = {k: list(static_catalog(k) or []) for k in PROVIDER_REGISTRY} if page in (None, "model") else {}
        models.update({k: [m for m in p.get("models", []) if isinstance(m, str)] for k, p in rows.items()})
        return dict(values=values, choices=choices, efforts=efforts, version=repr(version),
                    providers=providers, oauth=sorted(_OAUTH_CAPABLE_PROVIDERS), configured=list(rows),
                    models=models, labels=labels, connections=connections,
                    personalities={k: render_personality_prompt(v) for k,v in personalities.items()},
                    files=list(FILES), memory=config.get("memory", {}).get("provider") or "")
    if action != "save" or q.get("version") != repr(version):
        return {"error": "conflict"}
    changes = q["changes"]
    for key, value in changes.items():
        if key not in values or type(value) is not type(values[key]):
            return {"error": "field"}
        if isinstance(value, str) and (len(value) > 32000 or "\0" in value or "${" in value):
            return {"error": "field"}
        if key in ("model.default", "model.provider") and not re.fullmatch(r"[\w.:/@+-]{1,256}", value):
            return {"error": "model"}
        if key == "agent.reasoning_effort" and value not in efforts:
            return {"error": "field"}
        if key == "display.personality" and value and value not in personalities:
            return {"error": "field"}
        if key in ("tts.provider", "stt.provider") and value not in choices[key[:3]] + [""]:
            return {"error": "field"}
    unset = []
    if "model.provider" in changes and changes["model.provider"] != values["model.provider"]:
        # Never forward a previous endpoint's secret or URL to a new provider.
        if any(config["model"].get(k) for k in ("api_key", "api", "extra_headers", "headers")):
            return {"error": "inline"}
        unset = ["model." + k for k in ("base_url", "api_base", "api_mode", "api_key_env", "key_env")
                 if k in config["model"]]
    if changes.get("tts.provider"):
        unset.append("tts.use_gateway")
    for key in ("stt.provider", "agent.reasoning_effort"):
        if changes.get(key) == "":
            del changes[key]
            unset.append(key)
    store.patch_keys(set_keys=changes, unset_keys=unset, expected_version=version)
    return {}


if __name__ == "__main__":
    print(json.dumps(handle(json.load(sys.stdin))))
