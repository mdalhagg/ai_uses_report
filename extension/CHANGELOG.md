# Changelog

All notable changes to the **AiUsesReport** extension are documented in this file.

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
