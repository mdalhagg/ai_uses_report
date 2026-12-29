#!/usr/bin/env python3
"""
Non-interactive JSON/CSV CLI bridge used by the VS Code / Antigravity IDE extension.
Zero external dependencies — reuses backend.scanner and backend.inventory directly.

Commands:
  python -X utf8 bridge.py stats --days 7 --provider all [--tz 3]
  python -X utf8 bridge.py models [--tz 3]
  python -X utf8 bridge.py csv --days 30 --provider all [--tz 3]
  python -X utf8 bridge.py summary [--tz 3]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend.inventory import collect_device_models  # noqa: E402
from backend.scanner import PERIOD_DAYS, collect_report, export_csv_bytes  # noqa: E402


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    parser = argparse.ArgumentParser(description="AiUsesReport extension bridge")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_stats = sub.add_parser("stats")
    p_stats.add_argument("--days", type=int, default=7)
    p_stats.add_argument("--provider", choices=["all", "antigravity", "codex", "claude", "deepseek"], default="all")
    p_stats.add_argument("--tz", type=float, default=None)

    p_models = sub.add_parser("models")
    p_models.add_argument("--tz", type=float, default=None)

    p_csv = sub.add_parser("csv")
    p_csv.add_argument("--days", type=int, default=30)
    p_csv.add_argument("--provider", choices=["all", "antigravity", "codex", "claude", "deepseek"], default="all")
    p_csv.add_argument("--tz", type=float, default=None)
    p_csv.add_argument("--period", choices=tuple(PERIOD_DAYS))

    p_sum = sub.add_parser("summary")
    p_sum.add_argument("--tz", type=float, default=None)

    args = parser.parse_args()

    try:
        if args.cmd == "stats":
            data = collect_report(days=args.days, provider=args.provider, tz_offset=args.tz)
            sys.stdout.write(json.dumps(data, ensure_ascii=False))
        elif args.cmd == "models":
            data = collect_device_models(tz_offset=args.tz)
            sys.stdout.write(json.dumps(data, ensure_ascii=False))
        elif args.cmd == "csv":
            raw = export_csv_bytes(days=args.days, provider=args.provider, tz_offset=args.tz, period=args.period)
            sys.stdout.buffer.write(raw)
            sys.stdout.buffer.flush()
        elif args.cmd == "summary":
            data = collect_report(days=7, provider="all", tz_offset=args.tz)
            compact = {
                "generated_at": data["generated_at"],
                "tz_label": data["tz_label"],
                "today": data["today"],
                "yesterday": data["yesterday"],
                "scan_ms": data["scan_ms"],
                "warnings": data["warnings"],
                "burn_rate": data["burn_rate"],
                "previous_periods": data["previous_periods"],
                "providers_week": data["providers_week"],
                "periods": {
                    "today": data["periods"]["today"],
                    "yesterday": data["periods"]["yesterday"],
                    "week": data["periods"]["week"],
                },
                "top_models_week": data["models"]["week"][:5],
                "top_projects_week": data["projects"]["week"][:5],
            }
            sys.stdout.write(json.dumps(compact, ensure_ascii=False))
        return 0
    except Exception as ex:
        sys.stderr.write(json.dumps({"error": str(ex)}, ensure_ascii=False) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
