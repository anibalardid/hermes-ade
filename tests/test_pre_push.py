import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
import host


class PrePushTest(unittest.TestCase):
    def test_only_push_allows_time_for_local_checks(self):
        result = subprocess.CompletedProcess([], 0, b"", b"")
        with patch.object(host.subprocess, "run", return_value=result) as run:
            host.git(ROOT, "status")
            self.assertEqual(run.call_args.kwargs["timeout"], 45)
            host.git(ROOT, "push", "--", "origin", "main")
            self.assertGreaterEqual(run.call_args.kwargs["timeout"], 1800)

    def test_push_checks_the_outgoing_commit_and_blocks_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "local checkout"
            root.mkdir()
            remote = Path(tmp) / "remote.git"

            def git(*args):
                return host.git(root, *args).strip()

            def commit():
                git("add", "package.json", "package-lock.json", "result")
                git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                    "commit", "-qm", "fixture", "--no-gpg-sign")
                return git("rev-parse", "HEAD")

            git("init", "-q", "-b", "main")
            git("init", "-q", "--bare", str(remote))
            git("config", "core.hooksPath", str(ROOT / ".githooks"))
            (root / "package.json").write_text(
                '{"scripts":{"verify":"grep -qx pass result || { echo failed-fixture >&2; exit 1; }"}}')
            (root / "package-lock.json").write_text('{"lockfileVersion":3,"packages":{"":{}}}')
            marker = root / "result"
            marker.write_text("pass\n")
            good = commit()
            marker.write_text("fail\n")
            bad = commit()
            marker.write_text("pass\n")

            # HEAD differs from the first outgoing commit; the working tree differs from the second.
            with patch.dict(os.environ, TMPDIR=tmp):
                git("push", str(remote), f"{good}:refs/heads/main")
                with self.assertRaisesRegex(ValueError, "failed-fixture"):
                    git("push", str(remote), f"{bad}:refs/heads/main")
            self.assertEqual(list(Path(tmp).glob("hermes-verify.*")), [])
            self.assertEqual(git("--git-dir", str(remote), "rev-parse", "refs/heads/main"), good)
            self.assertEqual(marker.read_text(), "pass\n")
