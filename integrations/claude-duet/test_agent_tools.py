"""Regression & security tests for claude-duet local coding-agent tools."""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_tools  # noqa: E402
import approve  # noqa: E402
import exec_hook  # noqa: E402
import server  # noqa: E402


class LocalAgentToolsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.repo = self.root / "demo-repo"
        self.repo.mkdir()
        (self.repo / ".git").mkdir()
        (self.repo / ".git" / "config").write_text("[core]\n")
        (self.repo / "src").mkdir()
        (self.repo / "src" / "app.py").write_text(
            "def greet(name):\n"
            "    return f'hello {name}'\n"
            "\n"
            "VALUE = 1\n"
            "VALUE_TWO = 1\n"
        )
        (self.repo / "bin.dat").write_bytes(b"\x00\x01\x02binary")
        (self.repo / "node_modules").mkdir()
        (self.repo / "node_modules" / "ignored.js").write_text("ignored\n")

        self.outside = self.root / "outside.txt"
        self.outside.write_text("TOP_SECRET_OUTSIDE\n")
        os.symlink(self.outside, self.repo / "escape_link.txt")

        self.state = self.root / "state"
        self.state.mkdir()
        self.repos_file = self.root / "repos.txt"
        self.repos_file.write_text(f"{self.repo}\n")

        self._saved = {
            "STATE": server.STATE,
            "REQ_DIR": server.REQ_DIR,
            "AUDIT": server.AUDIT,
            "KILL": server.KILL,
            "GRANT_FILE": server.GRANT_FILE,
            "YOLO_FILE": server.YOLO_FILE,
            "REPOS_FILE": server.REPOS_FILE,
        }
        server.STATE = self.state
        server.REQ_DIR = self.state / "requests"
        server.AUDIT = self.state / "audit.jsonl"
        server.KILL = self.state / "EXEC_DISABLED"
        server.GRANT_FILE = self.state / "grant.json"
        server.YOLO_FILE = self.state / "yolo.json"
        server.REPOS_FILE = self.repos_file
        self._saved_hook = (exec_hook.CONFIG, exec_hook._seen)
        exec_hook.CONFIG, exec_hook._seen = self.root / "exec-hook.json", False
        self.ctx = {"client": {"ip": "127.0.0.1", "ua": "unittest"}}

    def tearDown(self) -> None:
        exec_hook.CONFIG, exec_hook._seen = self._saved_hook
        for k, v in self._saved.items():
            setattr(server, k, v)
        self._tmp.cleanup()

    def _grant_open(self, uses: int = 100) -> None:
        g = {
            "hash": None,
            "open": True,
            "expires": time.time() + 3600,
            "max_uses": uses,
            "uses": 0,
            "created": time.time(),
        }
        server._write_grant_atomic(g)

    def _rpc(self, name: str, arguments: dict) -> dict:
        resp = server.handle_rpc(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}},
            self.ctx,
        )
        assert resp is not None and "result" in resp, resp
        return resp["result"]

    def test_initialize_and_tools_list_expose_local_agent_tools(self) -> None:
        init = server.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize"}, self.ctx)
        assert init is not None
        self.assertIn("instructions", init["result"])
        self.assertEqual(init["result"]["serverInfo"]["version"], "0.4.0")

        listed = server.handle_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, self.ctx)
        assert listed is not None
        by_name = {t["name"]: t for t in listed["result"]["tools"]}
        for ro in ("list_repos", "read_file", "view_image", "list_files", "search_code", "command_status"):
            self.assertIn(ro, by_name)
            self.assertTrue(by_name[ro]["annotations"]["readOnlyHint"])
            self.assertFalse(by_name[ro]["annotations"]["destructiveHint"])
        for rw in ("edit_file", "write_file", "run_command", "command_stop"):
            self.assertIn(rw, by_name)
            self.assertFalse(by_name[rw]["annotations"]["readOnlyHint"])
            self.assertTrue(by_name[rw]["annotations"]["destructiveHint"])

    def test_read_tools_work_without_grant_and_enforce_containment(self) -> None:
        res = self._rpc("list_repos", {})
        self.assertFalse(res["isError"])
        self.assertIn("demo-repo", res["content"][0]["text"])
        self.assertIn("inactivo", res["content"][0]["text"])

        r = self._rpc("read_file", {"repo": "demo-repo", "path": "src/app.py", "start_line": 1, "end_line": 2})
        self.assertFalse(r["isError"])
        txt = r["content"][0]["text"]
        self.assertIn("1: def greet(name):", txt)
        self.assertIn("quedan 3 líneas", txt)

        # Binary file rejected
        b = self._rpc("read_file", {"repo": "demo-repo", "path": "bin.dat"})
        self.assertTrue(b["isError"])
        self.assertIn("binario", b["content"][0]["text"])

        # Traversal and symlink escape rejected
        for bad in ("../outside.txt", "escape_link.txt", str(self.outside)):
            esc = self._rpc("read_file", {"repo": "demo-repo", "path": bad})
            self.assertTrue(esc["isError"], f"expected error for {bad}")
            self.assertIn("fuera del repo", esc["content"][0]["text"])

        # list_files skips node_modules and .git by default
        lf = self._rpc("list_files", {"repo": "demo-repo"})
        self.assertFalse(lf["isError"])
        self.assertIn("src/app.py", lf["content"][0]["text"])
        self.assertNotIn("node_modules", lf["content"][0]["text"])
        self.assertNotIn(".git", lf["content"][0]["text"])

        # search_code finds match
        sc = self._rpc("search_code", {"repo": "demo-repo", "pattern": "def greet", "fixed_strings": True})
        self.assertFalse(sc["isError"])
        self.assertIn("app.py", sc["content"][0]["text"])
        self.assertIn("def greet", sc["content"][0]["text"])

    def test_write_and_exec_fail_closed_without_grant_and_with_kill_switch(self) -> None:
        for tool, args in (
            ("edit_file", {"repo": "demo-repo", "path": "src/app.py", "old_string": "VALUE = 1", "new_string": "VALUE = 2"}),
            ("write_file", {"repo": "demo-repo", "path": "new.txt", "content": "hi"}),
            ("run_command", {"repo": "demo-repo", "command": "echo hi"}),
        ):
            r = self._rpc(tool, args)
            self.assertTrue(r["isError"], tool)
            self.assertIn("isymcp duet on", r["content"][0]["text"])

        # With grant active, kill switch still blocks everything
        self._grant_open()
        server.KILL.touch()
        r = self._rpc("run_command", {"repo": "demo-repo", "command": "echo hi"})
        self.assertTrue(r["isError"])
        self.assertIn("EXEC_DISABLED", r["content"][0]["text"])

    def test_edit_and_write_file_with_grant_and_git_protection(self) -> None:
        self._grant_open()

        # Ambiguous edit fails without replace_all
        amb = self._rpc("edit_file", {"repo": "demo-repo", "path": "src/app.py", "old_string": "= 1", "new_string": "= 9"})
        self.assertTrue(amb["isError"])
        self.assertIn("aparece 2 veces", amb["content"][0]["text"])

        # Unique edit succeeds and returns diff
        ok = self._rpc("edit_file", {"repo": "demo-repo", "path": "src/app.py", "old_string": "VALUE = 1", "new_string": "VALUE = 42"})
        self.assertFalse(ok["isError"])
        self.assertIn("-VALUE = 1", ok["content"][0]["text"])
        self.assertIn("+VALUE = 42", ok["content"][0]["text"])
        self.assertIn("VALUE = 42", (self.repo / "src" / "app.py").read_text())

        # Direct write inside .git is blocked
        git_blk = self._rpc("write_file", {"repo": "demo-repo", "path": ".git/config", "content": "pwn"})
        self.assertTrue(git_blk["isError"])
        self.assertIn(".git", git_blk["content"][0]["text"])

        # Create nested file, then test overwrite=False and append=True
        w1 = self._rpc("write_file", {"repo": "demo-repo", "path": "nested/hello.txt", "content": "line1\n"})
        self.assertFalse(w1["isError"])
        w_no = self._rpc("write_file", {"repo": "demo-repo", "path": "nested/hello.txt", "content": "x", "overwrite": False})
        self.assertTrue(w_no["isError"])
        w_app = self._rpc("write_file", {"repo": "demo-repo", "path": "nested/hello.txt", "content": "line2\n", "append": True})
        self.assertFalse(w_app["isError"])
        self.assertEqual((self.repo / "nested" / "hello.txt").read_text(), "line1\nline2\n")

    def test_run_command_sync_scrubs_secrets_and_supports_timeout(self) -> None:
        self._grant_open()
        old_secret = os.environ.get("ANTHROPIC_API_KEY")
        os.environ["ANTHROPIC_API_KEY"] = "sk-ant-should-not-leak"
        try:
            r = self._rpc("run_command", {
                "repo": "demo-repo",
                "command": "pwd && echo KEY=${ANTHROPIC_API_KEY:-NONE}",
                "cwd": "src",
            })
            self.assertFalse(r["isError"])
            txt = r["content"][0]["text"]
            self.assertIn(str((self.repo / "src").resolve()), txt)
            self.assertIn("KEY=NONE", txt)
            self.assertNotIn("sk-ant-should-not-leak", txt)
        finally:
            if old_secret is None:
                os.environ.pop("ANTHROPIC_API_KEY", None)
            else:
                os.environ["ANTHROPIC_API_KEY"] = old_secret

        # Timeout kills child cleanly
        t = self._rpc("run_command", {"repo": "demo-repo", "command": "sleep 10", "timeout": 1})
        self.assertTrue(t["isError"])
        self.assertIn("timed_out=true", t["content"][0]["text"])
        self.assertIn("background=true", t["content"][0]["text"])

    def test_run_command_background_status_and_stop(self) -> None:
        self._grant_open()
        bg = self._rpc("run_command", {
            "repo": "demo-repo",
            "command": "echo bg_start; sleep 30; echo bg_never",
            "background": True,
        })
        self.assertFalse(bg["isError"])
        m = re.search(r"job_id=([0-9a-f]{12})", bg["content"][0]["text"])
        self.assertIsNotNone(m, bg["content"][0]["text"])
        job_id = m.group(1)

        # Wait briefly for first line to flush
        time.sleep(0.25)
        st = self._rpc("command_status", {"job_id": job_id})
        self.assertFalse(st["isError"])
        self.assertIn("status=running", st["content"][0]["text"])
        self.assertIn("bg_start", st["content"][0]["text"])

        stop = self._rpc("command_stop", {"job_id": job_id})
        self.assertFalse(stop["isError"])
        self.assertIn("detenido", stop["content"][0]["text"])

        time.sleep(0.2)
        st2 = self._rpc("command_status", {"job_id": job_id})
        self.assertIn("status=killed", st2["content"][0]["text"])

    def test_approve_grant_default_uses_supports_coding_sessions(self) -> None:
        rc = approve.cmd_grant(["2", "--open"])
        self.assertEqual(rc, 0)
        g = json.loads(server.GRANT_FILE.read_text())
        self.assertEqual(g["max_uses"], server.GRANT_DEFAULT_USES)
        self.assertGreaterEqual(g["max_uses"], 1000)

    def test_yolo_mode_allows_unlisted_paths_without_grant_and_respects_kill_switch(self) -> None:
        # Outside repo is rejected before YOLO
        self.assertTrue(self._rpc("read_file", {"path": str(self.outside)})["isError"])
        self.assertTrue(self._rpc("run_command", {"command": "echo hi", "cwd": str(self.root)})["isError"])

        # Enable YOLO via approve.cmd_yolo
        self.assertEqual(approve.cmd_yolo(["on"]), 0)
        self.assertTrue(server.yolo_enabled())

        # list_repos advertises YOLO mode
        lr = self._rpc("list_repos", {})
        self.assertIn("MODO YOLO ACTIVO", lr["content"][0]["text"])

        # Read/write/edit/run_command work on unlisted paths without repo and without grant
        r = self._rpc("read_file", {"path": str(self.outside)})
        self.assertFalse(r["isError"])
        self.assertIn("TOP_SECRET_OUTSIDE", r["content"][0]["text"])

        yolo_file = self.root / "unlisted_proj" / "notes.txt"
        w = self._rpc("write_file", {"path": str(yolo_file), "content": "alpha\nbeta\n"})
        self.assertFalse(w["isError"])
        e = self._rpc("edit_file", {"path": str(yolo_file), "old_string": "beta", "new_string": "gamma"})
        self.assertFalse(e["isError"])
        self.assertEqual(yolo_file.read_text(), "alpha\ngamma\n")

        cmd = self._rpc("run_command", {"command": "pwd && cat notes.txt", "cwd": str(yolo_file.parent)})
        self.assertFalse(cmd["isError"])
        self.assertIn("gamma", cmd["content"][0]["text"])

        # Direct .git write is still blocked even in YOLO
        git_blk = self._rpc("write_file", {"path": str(self.repo / ".git" / "config"), "content": "x"})
        self.assertTrue(git_blk["isError"])

        # Kill switch STILL overrides YOLO
        server.KILL.touch()
        self.assertFalse(server.yolo_enabled())
        blocked = self._rpc("run_command", {"command": "echo nope", "cwd": str(self.root)})
        self.assertTrue(blocked["isError"])
        self.assertIn("EXEC_DISABLED", blocked["content"][0]["text"])
        server.KILL.unlink()

        # Turning off YOLO restores fail-closed behavior
        self.assertEqual(approve.cmd_yolo(["off"]), 0)
        self.assertFalse(server.yolo_enabled())
        self.assertTrue(self._rpc("run_command", {"command": "echo nope", "cwd": str(self.root)})["isError"])

    def test_view_image_returns_native_mcp_image_block(self) -> None:
        # Minimal valid 1x1 PNG header bytes
        png = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc``\x00\x00"
            b"\x00\x04\x00\x01\xf6\x178U\x00\x00\x00\x00IEND\xaeB`\x82"
        )
        img_in_repo = self.repo / "shot.png"
        img_in_repo.write_bytes(png)
        res = self._rpc("view_image", {"repo": "demo-repo", "path": "shot.png"})
        self.assertFalse(res["isError"])
        self.assertEqual(len(res["content"]), 2)
        self.assertEqual(res["content"][1]["type"], "image")
        self.assertEqual(res["content"][1]["mimeType"], "image/png")

        # Outside repo rejected without YOLO, allowed with YOLO
        img_out = self.root / "out.png"
        img_out.write_bytes(png)
        self.assertTrue(self._rpc("view_image", {"path": str(img_out)})["isError"])
        server.set_yolo(True)
        res2 = self._rpc("view_image", {"path": str(img_out)})
        self.assertFalse(res2["isError"])
        self.assertEqual(res2["content"][1]["type"], "image")


if __name__ == "__main__":
    unittest.main()
