"""Apikeys de Duet: el servidor acepta hashes del índice y nunca ve la key en claro.

Cubre load_key_hashes/key_hash_allowed y el camino HTTP real (make_handler):
key válida != 401, key revocada y token ausente = 401.
"""
from pathlib import Path
import hashlib
import http.client
import json
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402

LEGACY = "token-legacy-de-prueba"


def sha(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


class DuetKeysTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self._orig = server.KEY_HASHES_FILE
        server.KEY_HASHES_FILE = self.dir / "keys.hashes.json"

    def tearDown(self):
        server.KEY_HASHES_FILE = self._orig
        self._tmp.cleanup()

    def write_index(self, keys: dict) -> None:
        server.KEY_HASHES_FILE.write_text(json.dumps({"version": 1, "keys": keys}))

    def test_active_key_hash_is_accepted(self):
        self.write_index({"a1b2c3d4": {"name": "default", "hash": sha("duet_abc"), "active": True}})
        hashes = server.load_key_hashes()
        self.assertEqual(hashes, {sha("duet_abc")})
        self.assertTrue(server.key_hash_allowed(b"Bearer duet_abc", hashes))

    def test_wrong_key_and_bare_value_are_rejected(self):
        hashes = {sha("duet_abc")}
        self.assertFalse(server.key_hash_allowed(b"Bearer duet_otra", hashes))
        self.assertFalse(server.key_hash_allowed(b"duet_abc", hashes))
        self.assertFalse(server.key_hash_allowed(b"", hashes))

    def test_revoked_key_is_rejected(self):
        self.write_index({"deadbeef": {"name": "vieja", "hash": sha("duet_rev"), "active": False}})
        self.assertEqual(server.load_key_hashes(), set())
        self.assertFalse(server.key_hash_allowed(b"Bearer duet_rev", server.load_key_hashes()))

    def test_missing_or_corrupt_index_fails_closed(self):
        self.assertEqual(server.load_key_hashes(), set())
        server.KEY_HASHES_FILE.write_text("{no es json")
        self.assertEqual(server.load_key_hashes(), set())
        self.assertFalse(server.key_hash_allowed(b"Bearer lo-que-sea", server.load_key_hashes()))

    def test_http_accepts_key_and_legacy_token(self):
        self.write_index({"aa11bb22": {"name": "default", "hash": sha("duet_http"), "active": True}})
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(LEGACY))
        port = httpd.server_address[1]
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            self.assertNotEqual(self.post(port, "duet_http"), 401)
            self.assertNotEqual(self.post(port, LEGACY), 401)
            self.assertEqual(self.post(port, "duet_mala"), 401)
            self.assertEqual(self.post(port, None), 401)
        finally:
            httpd.shutdown()
            httpd.server_close()
            t.join(timeout=2)

    @staticmethod
    def post(port: int, bearer: str | None) -> int:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        headers = {"Content-Type": "application/json"}
        if bearer is not None:
            headers["Authorization"] = f"Bearer {bearer}"
        try:
            conn.request("POST", "/mcp", body=b"no-json", headers=headers)
            return conn.getresponse().status
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
