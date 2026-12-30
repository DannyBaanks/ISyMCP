"""El freno de comandos se aplica en YOLO y falla cerrado."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import exec_hook  # noqa: E402
import server  # noqa: E402
import test_agent_tools  # noqa: E402

HOOK = '''import json, sys
p = json.load(sys.stdin)
assert p["tool_name"] == "Bash" and p["cwd"]
if "FORBIDDEN" in p["tool_input"]["command"]:
    print(json.dumps({"hookSpecificOutput": {"permissionDecision": "deny", "permissionDecisionReason": "motivo-x"}}))
'''


class ExecHookTest(unittest.TestCase):
    setUp_base = test_agent_tools.LocalAgentToolsTest.setUp
    _rpc = test_agent_tools.LocalAgentToolsTest._rpc

    def setUp(self) -> None:
        self.setUp_base()
        server.set_yolo(True)
        self.marker = self.root / "ran.txt"

    tearDown = test_agent_tools.LocalAgentToolsTest.tearDown

    def _hook(self, code: str, timeout: float = 5) -> Path:
        script = self.root / "hook.py"
        script.write_text(code)
        exec_hook.CONFIG.write_text(json.dumps({"argv": [sys.executable, str(script)], "timeout": timeout}))
        return script

    def _run(self, tag: str = "", **extra) -> dict:
        return self._rpc("run_command", {"command": f'echo {tag} > "{self.marker}"', "cwd": str(self.root), **extra})

    def _assert_blocked(self, result: dict, text: str) -> None:
        self.assertTrue(result["isError"])
        self.assertIn(text, result["content"][0]["text"])
        self.assertFalse(self.marker.exists(), "el comando se ejecutó")

    def test_denies_in_yolo_sync_and_background_and_audits(self) -> None:
        self._hook(HOOK)
        self._assert_blocked(self._run("FORBIDDEN"), "motivo-x")
        self._assert_blocked(self._run("FORBIDDEN", background=True), "motivo-x")
        self.assertIn("motivo-x", server.AUDIT.read_text())

    def test_allows_other_commands(self) -> None:
        self._hook(HOOK)
        self.assertFalse(self._run("ok")["isError"])
        self.assertTrue(self.marker.exists())

    def test_without_config_nothing_changes(self) -> None:
        self.assertFalse(self._run("FORBIDDEN")["isError"])
        self.assertIn("sin configurar", self._rpc("list_repos", {})["content"][0]["text"])

    def test_fails_closed(self) -> None:
        broken = {
            "crash": "raise SystemExit(1)",
            "garbage": "print('no json')",
            "not an object": "print('[]')",
            "unknown decision": "print('{\"hookSpecificOutput\": {\"permissionDecision\": \"quizá\"}}')",
        }
        for name, code in broken.items():
            with self.subTest(name):
                self._hook(code)
                self._assert_blocked(self._run(), "falló")
        with self.subTest("timeout"):
            self._hook("import time; time.sleep(5)", timeout=0.2)
            self._assert_blocked(self._run(), "a tiempo")
        with self.subTest("bad config"):
            exec_hook.CONFIG.write_text("{")
            self._assert_blocked(self._run(), "ilegible")
        with self.subTest("missing program"):
            exec_hook.CONFIG.write_text(json.dumps({"argv": [str(self.root / "nope")]}))
            self._assert_blocked(self._run(), "no se pudo consultar")
        with self.subTest("config removed while running"):
            exec_hook.CONFIG.unlink()
            self._assert_blocked(self._run(), "desapareció")

    def test_exit_code_2_and_ask_deny(self) -> None:
        self._hook("import sys; sys.stderr.write('motivo-2'); sys.exit(2)")
        self._assert_blocked(self._run(), "motivo-2")
        self._hook("print('{\"hookSpecificOutput\": {\"permissionDecision\": \"ask\"}}')")
        self._assert_blocked(self._run(), "denegado")

    def test_file_tools_cannot_edit_the_guard(self) -> None:
        script = self._hook(HOOK)
        link = self.root / "alias.py"
        link.symlink_to(script)
        for path in (script, link, exec_hook.CONFIG):
            before = path.read_text()
            w = self._rpc("write_file", {"path": str(path), "content": "", "overwrite": True})
            e = self._rpc("edit_file", {"path": str(path), "old_string": before[:6], "new_string": "zzz"})
            self.assertTrue(w["isError"] and e["isError"])
            self.assertIn("freno", w["content"][0]["text"])
            self.assertIn("freno", e["content"][0]["text"])
            self.assertEqual(path.read_text(), before)


if __name__ == "__main__":
    unittest.main()
