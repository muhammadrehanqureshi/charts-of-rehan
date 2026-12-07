"""The shared HTTP reader: the form POST the historical endpoint needs."""

from __future__ import annotations

import http.server
import sys
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from charts.fetch import Session  # noqa: E402


class _Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        self.server.seen = {
            "path": self.path,
            "headers": dict(self.headers),
            "body": self.rfile.read(length),
        }
        payload = b'{"ok": true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


class SessionPostTest(unittest.TestCase):
    def test_post_sends_an_encoded_form_and_returns_the_reply(self):
        server = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/history"
            reply = Session(headers={"User-Agent": "test"}).post(
                url,
                data={"date": "2026-12-04"},
                headers={"X-Req-Id": "signed"},
                timeout=5,
            )
        finally:
            server.shutdown()
            server.server_close()
            thread.join(5)

        self.assertEqual(reply.status_code, 200)
        self.assertEqual(reply.json(), {"ok": True})
        self.assertEqual(server.seen["path"], "/history")
        self.assertEqual(server.seen["body"], b"date=2026-12-04")
        self.assertEqual(server.seen["headers"].get("X-Req-Id"), "signed")
        self.assertTrue(
            server.seen["headers"].get("Content-Type", "")
            .startswith("application/x-www-form-urlencoded")
        )

    def test_post_passes_bytes_through(self):
        server = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/history"
            Session().post(url, data=b"raw=1", timeout=5)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(5)

        self.assertEqual(server.seen["body"], b"raw=1")


if __name__ == "__main__":
    unittest.main()
