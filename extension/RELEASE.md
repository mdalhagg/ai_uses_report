## Detailed Token Accounting & Enhanced Reports (`v1.3.2`)

- **Verified Token Accounting Breakdown panel:** shows all 5 token buckets (`Uncached`, `Cache Write`, `Cache Read`, `Output`, and `Reasoning` explicitly marked as included inside output) with a proportional stacked bar and live reconciliation formulas.
- **Complete Tables & Totals:** added `Cache Write`, `Fresh + Out`, and `Total` sortable columns plus `<tfoot>` totals rows across Models, Projects, and Sessions tables, and added `Cache Write` to Sources & output split.
- **Detailed One-Page HTML / PDF Report:** now includes the 5-bucket breakdown, live formula, Sources table, Top 10 Sessions table, totals footer, and provider normalization methodology.
- **Copy Summary:** now includes all 5 token buckets and verified totals.

## التحديث

حمّل ملف `ai-uses-report-1.3.2.vsix` وثبّته عبر `Extensions → Install from VSIX…` ثم أعد تحميل النافذة (`Reload Window`):

```powershell
code --install-extension "ai-uses-report-1.3.2.vsix" --force
```
