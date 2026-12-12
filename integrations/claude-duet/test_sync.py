"""Local regression checks for the read-only repository inventory."""
from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from server import _sync_line, load_extra_read_tools  # noqa: E402


class SyncTest(unittest.TestCase):
    def test_archived_branch_can_receive_new_work(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)

            def git(*args):
                return subprocess.check_output([
                    "git", "-C", folder, "-c", "user.name=Duet test",
                    "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
                    "-c", "core.hooksPath=/dev/null", *args
                ], text=True).strip()

            git("init", "-q", "-b", "master")
            git("commit", "--allow-empty", "-qm", "base")
            base = git("rev-parse", "HEAD")
            git("switch", "-qc", "work")
            git("commit", "--allow-empty", "-qm", "saved")
            git("update-ref", "refs/backup/test/ramas/work", "HEAD")
            git("commit", "--allow-empty", "-qm", "new")
            git("switch", "-q", "master")
            line = _sync_line(path, {"github": "example/demo"}, {"example/demo": ("master", base)})
            self.assertIn("base=origin/master sin_subir=0 sin_bajar=0 sin_confirmar=0", line)
            self.assertIn("otras_ramas=1 archivados=1", line)


class ExtraReadToolsTest(unittest.TestCase):
    def test_missing_file_means_no_extra_tools(self):
        self.assertEqual(load_extra_read_tools(Path("/nonexistent/read-tools.json")), {})

    def test_only_fixed_argv_lists_are_accepted(self):
        with tempfile.TemporaryDirectory() as folder:
            cfg = Path(folder) / "read-tools.json"
            cfg.write_text(json.dumps({
                "board": {"description": "tablero", "argv": ["echo", "ok"], "cwd": folder},
                "shell_string": {"argv": "echo ok; rm -rf /"},
                "Bad Name": {"argv": ["echo"]},
            }))
            tools = load_extra_read_tools(cfg)
            self.assertEqual(list(tools), ["board"])
            self.assertEqual(tools["board"]["argv"], ["echo", "ok"])
            self.assertEqual(tools["board"]["cwd"], folder)


class CodexProfileTest(unittest.TestCase):
    def test_profile_only_when_file_exists(self):
        import os
        import server
        with tempfile.TemporaryDirectory() as folder:
            old = os.environ.get("CODEX_HOME")
            os.environ["CODEX_HOME"] = folder
            try:
                argv = server.AGENTS["codex"]("/repo", "hola")
                self.assertNotIn("-p", argv)
                Path(folder, f"{server.CODEX_PROFILE}.config.toml").write_text("")
                argv = server.AGENTS["codex"]("/repo", "hola")
                self.assertEqual(argv[:4], ["codex", "exec", "-p", server.CODEX_PROFILE])
                self.assertEqual(argv[-1], "hola")
            finally:
                if old is None:
                    os.environ.pop("CODEX_HOME", None)
                else:
                    os.environ["CODEX_HOME"] = old
