## DeepSeek Harness & 4-Provider Main Strip (`v1.3.1`)

- **DeepSeek Harness support:** reads `~/.dsh/sessions/**/*.jsonl.zstd` (respecting `DSH_HOME`) with `request/context` model tracking, `cwd` project extraction, `deepseek_total` CSV column, and inventory listing.
- **Multi-frame Zstandard fix in Node.js:** `decompressZstdAll` now decodes every concatenated Zstandard frame (matching Python's `compression.zstd`).
- **4-Provider Quick Bar:** Antigravity, Codex, Claude Code, and DeepSeek are now always displayed side-by-side at the top of the main dashboard and in the sidebar.

## التحديث

حمّل ملف `ai-uses-report-1.3.1.vsix` وثبّته عبر `Extensions → Install from VSIX…` ثم أعد تحميل النافذة (`Reload Window`):

```powershell
code --install-extension "ai-uses-report-1.3.1.vsix" --force
```
