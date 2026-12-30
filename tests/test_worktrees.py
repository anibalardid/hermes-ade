import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import host


class WorktreeRemovalTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.link = self.root / "linked checkout"
        host.git(self.root, "init", "-q", "-b", "main")
        (self.root / ".gitignore").write_text(".env\n")
        host.git(self.root, "add", ".gitignore")
        self.commit(self.root)
        host.git(self.root, "worktree", "add", "-q", "--detach", str(self.link))

    def commit(self, path):
        host.git(path, "-c", "user.email=test@example.invalid", "-c", "user.name=Test",
                 "commit", "-qm", "test", "--no-gpg-sign", "--allow-empty")

    def remove(self, root, path):
        ref = next(r for r in host.worktrees(root) if r["worktree"] == str(path))
        return host.handle(dict(op="removeWorktree", root=str(root), branch=ref["name"],
                                worktree=str(path), head=ref["head"], confirmed=True))

    def test_protects_main_even_when_opened_from_linked_checkout(self):
        for directory in (self.root, self.link):
            with self.assertRaisesRegex(ValueError, "main worktree"):
                self.remove(self.link, directory)
            self.assertTrue(directory.exists())

    def test_protects_ignored_files_and_tracked_edits(self):
        for name in (".env", ".gitignore"):
            path = self.link / name
            path.write_text("local data")
            with self.assertRaisesRegex(ValueError, "changes"):
                self.remove(self.root, self.link)
            self.assertEqual(path.read_text(), "local data")
            if name == ".env":
                path.unlink()

    def test_protects_detached_commit_until_named(self):
        self.commit(self.link)
        with self.assertRaisesRegex(ValueError, "detached commit"):
            self.remove(self.root, self.link)
        host.git(self.link, "branch", "saved")
        self.remove(self.root, self.link)
        self.assertFalse(self.link.exists())
        host.git(self.root, "show-ref", "--verify", "refs/heads/saved")
