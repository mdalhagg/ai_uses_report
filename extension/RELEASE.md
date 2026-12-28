## Bilingual EN/AR, Claude Code, Projects & Burn Rate (`v1.3.0`)

- **Full bilingual UI (`EN` LTR ↔ `AR` RTL):** instant topbar toggle (`EN / ع`) and `aiUsesReport.language` (`auto | ar | en`) setting syncing dashboard, sidebar, and status bar.
- **Claude Code support:** reads `~/.claude/projects/**/*.jsonl` (respecting `CLAUDE_CONFIG_DIR`), deduplicates streaming snapshots, adds purple stacked bars, `claude` filter, `claude_total` CSV column, and inventory listing.
- **Rolling 5h & 24h burn-rate strip + 7-day pace delta:** compares current 7-day usage against the previous 7 days.
- **Projects breakdown:** groups usage by workspace/project across Codex, Claude Code, and T3 Code.
- **One-page printable HTML / PDF report:** native save dialog inside VS Code / Antigravity IDE, direct download in the web dashboard.
- **Upgraded sidebar & status bar:** collapsible `<details open>` sections, agent split mini-bars, top projects, and `rate5h` status bar metric.

## التحديث

حمّل ملف `ai-uses-report-1.3.0.vsix` وثبّته عبر `Extensions → Install from VSIX…` ثم أعد تحميل النافذة.
