#!/usr/bin/env python3
"""
AiUsesReport — local web server (127.0.0.1 only, zero external dependencies).
Run: python server.py --open
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import socket
import sys
import urllib.parse
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "static"
sys.path.insert(0, str(ROOT))

from backend.inventory import collect_device_models  # noqa: E402
from backend.scanner import PERIOD_DAYS, collect_report, export_csv_bytes, list_sources_status  # noqa: E402

mimetypes.add_type("application/javascript; charset=utf-8", ".js")
mimetypes.add_type("text/css; charset=utf-8", ".css")
mimetypes.add_type("text/html; charset=utf-8", ".html")


def pick_free_port(host: str, preferred: int, tries: int = 20) -> int:
    for p in range(preferred, preferred + tries):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((host, p))
                return p
            except OSError:
                continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind((host, 0))
        return int(s.getsockname()[1])


class ReportHandler(SimpleHTTPRequestHandler):
    default_tz_offset: float | None = None

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def log_message(self, format: str, *args) -> None:
        # Keep console output crisp and quiet for routine asset requests
        msg = format % args
        if "/api/" in msg or " 404 " in msg or " 500 " in msg:
            print(f"[AiUsesReport] {msg}")

    def _send_bytes(self, code: int, body: bytes, content_type: str, extra_headers: dict[str, str] | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            payload = {"ok": True, "sources": list_sources_status()}
            self._send_bytes(200, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")
            return

        if path == "/api/stats":
            try:
                days = int((qs.get("days") or ["30"])[0])
            except ValueError:
                days = 30
            provider = (qs.get("provider") or ["all"])[0]
            if provider not in ("all", "antigravity", "codex", "claude", "deepseek"):
                provider = "all"
            tz_raw = (qs.get("tz") or [None])[0]
            tz_off = self.default_tz_offset
            if tz_raw is not None:
                try:
                    tz_off = float(tz_raw)
                except ValueError:
                    pass
            try:
                data = collect_report(days=days, provider=provider, tz_offset=tz_off)
                body = json.dumps(data, ensure_ascii=False).encode("utf-8")
                self._send_bytes(200, body, "application/json; charset=utf-8")
            except Exception as ex:
                err = json.dumps({"error": str(ex)}, ensure_ascii=False).encode("utf-8")
                self._send_bytes(500, err, "application/json; charset=utf-8")
            return

        if path == "/api/models":
            try:
                data = collect_device_models(tz_offset=self.default_tz_offset)
                body = json.dumps(data, ensure_ascii=False).encode("utf-8")
                self._send_bytes(200, body, "application/json; charset=utf-8")
            except Exception as ex:
                err = json.dumps({"error": str(ex)}, ensure_ascii=False).encode("utf-8")
                self._send_bytes(500, err, "application/json; charset=utf-8")
            return

        if path == "/api/export.csv":
            try:
                days = int((qs.get("days") or ["30"])[0])
            except ValueError:
                days = 30
            provider = (qs.get("provider") or ["all"])[0]
            if provider not in ("all", "antigravity", "codex", "claude", "deepseek"):
                provider = "all"
            try:
                period = (qs.get("period") or [None])[0]
                if period not in PERIOD_DAYS:
                    period = None
                tz = (qs.get("tz") or [self.default_tz_offset])[0]
                try:
                    tz = float(tz) if tz is not None else None
                except ValueError:
                    tz = self.default_tz_offset
                body = export_csv_bytes(days=days, provider=provider, tz_offset=tz, period=period)
                label = period or f"{max(1, min(365, days))}d"
                fname = f"ai-usage-{provider}-{label}.csv"
                self._send_bytes(
                    200,
                    body,
                    "text/csv; charset=utf-8",
                    {"Content-Disposition": f'attachment; filename="{fname}"'},
                )
            except Exception as ex:
                err = json.dumps({"error": str(ex)}, ensure_ascii=False).encode("utf-8")
                self._send_bytes(500, err, "application/json; charset=utf-8")
            return

        # Serve SPA entry for root or unknown non-file routes
        if path == "/":
            self.path = "/index.html"
        return super().do_GET()


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    parser = argparse.ArgumentParser(description="AiUsesReport local web server")
    parser.add_argument("--port", type=int, default=8787, help="Preferred localhost port (default: 8787)")
    parser.add_argument("--open", action="store_true", help="Open dashboard URL in default browser")
    parser.add_argument("--tz-offset", type=float, default=None, help="Override UTC offset in hours")
    args = parser.parse_args()

    host = "127.0.0.1"
    port = pick_free_port(host, args.port)
    ReportHandler.default_tz_offset = args.tz_offset

    url = f"http://{host}:{port}"
    server = ThreadingHTTPServer((host, port), ReportHandler)
    print(f"AiUsesReport running at {url}  (Press Ctrl+C to stop)")

    if args.open:
        try:
            webbrowser.open(url)
        except Exception:
            pass

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping AiUsesReport...")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
