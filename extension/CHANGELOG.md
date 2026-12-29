# Changelog

All notable changes to the **AiUsesReport** extension are documented in this file.

## [1.3.2] - 2026-12-29

### Added
- **Verified Token Accounting Breakdown panel** showing proportional stacked bar, exact counts for all 5 buckets (`Uncached`, `Cache Write`, `Cache Read`, `Output`, `Reasoning` clearly marked as included inside output), and live verification formulas (`Total` & `Fresh + output` & `Cache hit %`).
- Added `Cache Write`, `Fresh + Out`, and `Total` sortable columns plus reconciliation `<tfoot>` total rows to Models, Projects, and Sessions tables, and `Cache Write` row to Sources & output split.
- Upgraded **printable one-page HTML / PDF report** with the full token breakdown, sources table, top 10 sessions table, table totals, and provider normalization methodology note.
- Included all 5 token buckets in **Copy summary**.

## [1.3.1] - 2026-12-29

### Added
- **DeepSeek Harness** log scanning (`~/.dsh/sessions/**/*.jsonl.zstd` and `.jsonl`, honoring `DSH_HOME`) with `request/context` model tracking, `cwd` project extraction, CSV column (`deepseek_total`), inventory integration, and rose stacked daily bars.
- Quick **4-provider filter strip** (`All · Antigravity · Codex · Claude Code · DeepSeek`) at the top of the main dashboard and all 4 agents always visible in the sidebar.
- Automated multi-frame Zstandard parity tests (`tests/test_deepseek.py`) and provider-bar UI tests.

### Fixed
- Fixed Node.js Zstandard decompression (`decompressZstdAll`) to decode **concatenated multi-frame** `.zstd` / `.zst` logs instead of stopping after the first frame (matching Python `compression.zstd`).

## [1.3.0] - 2026-12-29

### Added
- Full bilingual **Arabic (RTL) & English (LTR)** interface (`static/i18n.js`) with instant `EN / ع` toggle and `aiUsesReport.language` (`auto | ar | en`) setting.
- **Claude Code** log scanning (`~/.claude/projects/**/*.jsonl`, respecting `CLAUDE_CONFIG_DIR`) with streaming-snapshot deduplication, provider filtering, stacked daily bars, CSV column (`claude_total`), and used-model inventory integration.
- **Rolling 5-hour & 24-hour burn-rate strip** plus 7-day pace comparison against the previous 7 days.
- **Per-project / workspace usage breakdown** extracted from Codex `session_meta.payload.cwd`, Claude Code `cwd`, and T3 Code project metadata.
- **Printable one-page HTML / PDF report export** (`exportHtml` → native Save Dialog in IDE, download in web) honoring active language, period, provider, and metric mode.
- Upgraded collapsible sidebar (`<details open>`) with 5h rolling burn rate, agent split mini-bars, top models, and top projects; added `rate5h` status bar metric.
- Automated tests for Claude Code parity, burn rate, projects, bilingual switching, HTML export, and English sidebar rendering.

## [1.2.2] - 2026-12-29

### Changed
- Translated extension `displayName`, `description`, sidebar view name, command titles, and setting descriptions in `package.json` to English for VS Code Marketplace and Open VSX listings.

## [1.2.1] - 2026-12-29

### Changed
- Changed extension publisher ID to `mdalhagg` for VS Code Marketplace and Open VSX Registry publishing.
  *(Users migrating from `mohammed-local.ai-uses-report` should uninstall the old ID once and install `mdalhagg.ai-uses-report`.)*
- Added marketplace metadata (`homepage`, `bugs`, `qna`, `galleryBanner`, `author`, trimmed keywords) and VSIX manifest repository/support/branding properties.
- Rewrote `extension/README.md` in bilingual English/Arabic with privacy and changelog links.
- Added synthetic sample-data screenshots (`docs/screenshots/usage.png`, `docs/screenshots/models.png`) and bundled `PRIVACY.md` and `CHANGELOG.md` inside the VSIX.
- Extended `.github/workflows/release.yml` with automated publishing jobs for **VS Code Marketplace** (`@vscode/vsce`) and **Open VSX** (`ovsx`), supporting both OIDC Trusted Publishing and PAT secrets.

## [1.2.0] - 2026-12-28

### Fixed
- Fixed double-counted inherited Codex token balances on forked sessions by computing the first event per file from `last_token_usage`.
- Isolated malformed log records and surfaced clear scan warnings when compressed logs cannot be read or pricing is incomplete.
- Fixed provider/period consistency across dashboard charts, status bar, sidebar, and CSV exports.
- Searched and sorted across all sessions instead of only the top 50.
- Improved local weight discovery and separated manifest-only entries and failed attempts from active/on-disk models.

### Added
- Bundled offline reference pricing (`backend/rates.json`) with optional user overrides in `~/.ai-uses-report/rates.json`.
- Background worker thread scanning (`lib/scan-worker.js`) with in-memory caching for unchanged files.
- Automated Python and Node.js test suites plus VSIX verification in GitHub Actions.

## [1.1.0] - 2026-12-28

### Changed
- Ported scanning and model inventory engines to pure zero-dependency Node.js using built-in `node:sqlite` and `zstd` so modern VS Code and Antigravity IDE no longer require Python.
- Retained Python `backend/bridge.py` strictly as fallback for older editor runtimes.

## [1.0.0] - 2026-12-28

### Added
- Initial VS Code and Antigravity IDE extension with status bar live readout, Activity Bar summary view, RTL Arabic dashboard panel, model inventory view, and native CSV export.
