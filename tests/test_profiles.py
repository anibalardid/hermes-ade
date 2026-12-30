import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import host
import profile_settings as settings


class ProfileTest(unittest.TestCase):
    def test_save_provider_on_new_profile_and_reset_reasoning(self):
        home = Path.cwd()
        cli, constants, config = Mock(), Mock(), Mock()
        cli.profiles.list_profile_names.return_value = ["astra"]
        cli.profiles.get_profile_dir.return_value = home
        constants.get_hermes_home.return_value = home
        constants.VALID_REASONING_EFFORTS = ["medium"]
        store = config.ConfigStore.active.return_value
        store.config_path = home / "config.yaml"
        store.cas_version.return_value = 1
        store.read.return_value = {"model": "", "agent": {"reasoning_effort": "medium"}}
        values = {"model.provider": "xai-oauth", "model.default": "grok-4.7"}
        with patch.dict(settings.os.environ), patch.dict(sys.modules, {
            "hermes_cli": cli, "hermes_constants": constants, "hermes_cli.config_store": config,
            "hermes_cli.personality": Mock(),
        }):
            result = settings.handle(dict(action="save", profile="astra", version="1",
                                          changes={**values, "agent.reasoning_effort": ""}))
            self.assertEqual(result, {})
            store.patch_keys.assert_called_once_with(set_keys=values, unset_keys=["agent.reasoning_effort"],
                                                     expected_version=1)
            store.read.return_value = {"model": {"provider": "other", "api_key": "private"}}
            self.assertEqual(settings.handle(dict(action="save", profile="astra", version="1", changes=values)),
                             {"error": "inline"})
            store.patch_keys.assert_called_once()

    def test_inherited_env_catalog_excludes_ambient_and_stale_keys(self):
        auth, inventory, config = Mock(), Mock(), Mock()
        auth._load_auth_store.return_value = {"credential_pool": {"local": [{"id": "own"}]}}
        auth.read_credential_pool.return_value = {
            "ollama-cloud": [{"source": "env:OLLAMA_API_KEY"}],
            "local": [{"source": "env:OLLAMA_API_KEY"}],
            "expired": [{"source": "env:MISSING"}],
        }
        config.load_env_file.return_value = {"OLLAMA_API_KEY": "private"}
        inventory.build_models_payload.side_effect = [
            {"providers": [{"slug": "xai-oauth"}]},
            {"providers": [{"slug": slug, "authenticated": True}
                           for slug in ("ollama-cloud", "ambient", "local", "expired")]},
        ]
        constants = Mock()
        constants.get_default_hermes_root.return_value = Path("/fixture")
        with patch.dict(sys.modules, {"hermes_cli.auth": auth, "hermes_cli.inventory": inventory,
                                      "hermes_cli.config": config, "hermes_constants": constants}):
            self.assertEqual(set(settings.inventory({})), {"ollama-cloud", "xai-oauth"})

    def test_credentials_require_confirmation_and_ownership_by_id(self):
        rows = [SimpleNamespace(id=key, auth_type="oauth", access_token="private", label="private")
                for key in ("shared", "own")]
        pool = Mock(_borrowed_root_ids={"shared"})
        pool.entries.return_value = rows
        pool.remove_index.return_value = rows[1]
        auth = Mock()
        auth.read_credential_pool.return_value = {}
        auth._load_auth_store.return_value = {"credential_pool": {"xai-oauth": [{"id": r.id} for r in rows]}}
        commands = Mock()
        commands.load_pool.return_value = pool
        catalog = {"xai-oauth": {}}
        with patch.dict(sys.modules, {"hermes_cli.auth": auth, "hermes_cli.auth_commands": commands}):
            shown = settings.credentials(catalog)
            self.assertNotIn("private", str(shown))
            self.assertEqual([r["removable"] for r in shown], [False, True])
            self.assertTrue(shown[0]["inherited"])
            q = dict(provider="xai-oauth", action="remove")
            for credential, confirmed in [("own", False), ("shared", True), ("2", True)]:
                self.assertIn("error", settings.credentials(catalog, dict(q, credential=credential, confirmed=confirmed)))
            pool.remove_index.assert_not_called()
            self.assertEqual(settings.credentials(catalog, dict(q, credential="own", confirmed=True)), {})
            pool.remove_index.assert_called_once_with(2)
            commands.release_removed_source.assert_called_once_with("xai-oauth", rows[1])

    def test_fields_exclude_secrets_and_command_configuration(self):
        config = {"model": {"api_key": "private", "default": "fast", "provider": "test"},
                  "tts": {"openai": {"voice": "nova", "api_key": "private"},
                          "providers": {"mine": {"command": "private"}}},
                  "stt": {"enabled": False, "local": {"model": "base"}}}
        values, choices = settings.fields(config)
        self.assertNotIn("private", str(values))
        self.assertEqual(values["model.default"], "fast")
        self.assertEqual(values["tts.openai.voice"], "nova")
        self.assertEqual(choices["tts"], ["openai"])
        self.assertFalse(values["stt.enabled"])

    def test_documents_are_read_only_and_scoped(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            (home / "SOUL.md").write_text("Instructions")
            (home / "AGENTS.md").symlink_to(home / "SOUL.md")
            self.assertEqual(settings.read_file(home, "SOUL.md"), {"text": "Instructions"})
            for path in (".env", "AGENTS.md", "../SOUL.md", "memories/USER.md"):
                self.assertIn("error", settings.read_file(home, path))

    def test_display_names_do_not_replace_profile_ids(self):
        with patch.object(host.shutil, "which", return_value="/bin/hermes"), \
                patch.object(host.subprocess, "run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = " ◆My team (default)  fast  running\n  Robot (robot)  small  stopped\n"
            info = host.handle({"op": "profiles", "exe": "hermes"})
            self.assertEqual(info["profiles"], ["default", "robot"])

    def test_commit_links_never_forward_credentials_or_unrecognized_origins(self):
        self.assertEqual(host.commit_base("https://user:private@github.com/team/test.git"),
                         "https://github.com/team/test/commit/")
        self.assertEqual(host.commit_base("git@gitlab.com:team/sub/test.git"),
                         "https://gitlab.com/team/sub/test/-/commit/")
        for url in ("file:///project", "https://github.com.invalid/org/test",
                    "https://github.com/org/name?token=private", "ssh://git@github.com/../repo"):
            self.assertEqual(host.commit_base(url), "")
