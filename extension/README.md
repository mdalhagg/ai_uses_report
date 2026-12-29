# AiUsesReport

Track **Antigravity, Codex, Claude Code, and DeepSeek Harness token usage** in VS Code or Antigravity IDE. Click the status bar to inspect rolling 5h/24h burn rates, project breakdowns, models, and sessions; compare fresh tokens with cache reads; and export daily CSV or printable one-page HTML/PDF reports. The dashboard and sidebar support **both English (LTR) and Arabic (RTL)** with light and dark themes.

[Privacy](https://github.com/mdalhagg/ai_uses_report/blob/main/extension/PRIVACY.md) · [Changelog](https://github.com/mdalhagg/ai_uses_report/blob/main/extension/CHANGELOG.md) · [Report an issue](https://github.com/mdalhagg/ai_uses_report/issues)

## راقب استهلاكك داخل المحرّر

تعرض الإضافة استهلاك اليوم في شريط الحالة. انقر على الرقم لفتح التقرير، أو اختر أيقونة **AiUsesReport** من الشريط الجانبي للوصول إلى الملخص والجرد والتصدير.

![English token usage dashboard with sample data](https://raw.githubusercontent.com/mdalhagg/ai_uses_report/main/docs/screenshots/usage-en.png)

![Arabic token usage dashboard with sample data](https://raw.githubusercontent.com/mdalhagg/ai_uses_report/main/docs/screenshots/usage.png)

*تستخدم الصور بيانات تجريبية. All screenshots use sample data.*

### كيف تعرف أيّ جلسة استهلكت أكثر؟

1. اختر **اليوم** أو **أمس** أو آخر **7 أو 30 أو 90 يومًا**. حدّد Codex أو Antigravity أو كليهما.
2. اختر **شامل الكاش** لمشاهدة إجمالي التوكنز. اختر **جديد + إخراج** لاستبعاد التوكنز المقروءة من الكاش. يشمل هذا المقياس كتابة الكاش عند تسجيلها.
3. راجع جدول الجلسات المرتّب حسب المقياس المختار. ابحث بالعنوان أو المعرّف أو النموذج.
4. اختر **نسخ ملخص** للمشاركة أو **تصدير CSV** لحفظ صف لكل يوم في الفترة المختارة.

تستند الأرقام إلى السجلات التي أمكن قراءتها من Codex وAntigravity، بما فيها جلسات Antigravity عبر T3 Code. راجع تحذيرات الفحص إذا بدا الاستهلاك ناقصًا. التكلفة تقدير لأسعار API، وقد تختلف عن الفاتورة أو حدود الاشتراك. يعرض التقرير مدى تغطية الأسعار للطلبات.

### ما النماذج الموجودة على جهازك؟

افتح **جميع النماذج** واختر **محلية على القرص** لعرض الأوزان المكتشفة وأحجامها. تساعدك الفلاتر الأخرى على تمييز ملفات التعريف التي تفتقر إلى الأوزان، والنماذج الواردة في السجلات، والمحاولات الفاشلة، وكتالوجات الأدوات.

![Arabic model inventory with sample data](https://raw.githubusercontent.com/mdalhagg/ai_uses_report/main/docs/screenshots/models.png)

يدعم الجرد مسارات Ollama وLM Studio وHugging Face. لإضافة مجلدات أخرى، اضبط `AI_USES_REPORT_MODEL_DIRS` قبل تشغيل المحرّر. افصل المسارات بعلامة `;` في Windows أو `:` في macOS وLinux. [دليل مسارات الفحص وتخصيص الأسعار](https://github.com/mdalhagg/ai_uses_report#readme)

## Getting started

1. Install AiUsesReport in your desktop editor. For manual installation, download the VSIX from [GitHub Releases](https://github.com/mdalhagg/ai_uses_report/releases), then choose **Extensions → Install from VSIX…**.
2. Open the Command Palette and search for **AiUsesReport**. Choose **Open Token Usage Dashboard** for the usage dashboard or **Show All AI Models** for the inventory.
3. If the dashboard is empty, check that the extension host can read your Codex or Antigravity session logs. Use **تحديث** to refresh after a new session.

The extension runs in the editor's Node.js runtime with built-in SQLite. Older runtimes without SQLite use a Python fallback. Reading compressed Codex logs requires Zstandard support in the active runtime. The scanner warns when it cannot read these logs. For the fallback, Python 3.14 or newer includes Zstandard support.

### Settings

| Setting | Default | What it controls |
| --- | --- | --- |
| `aiUsesReport.language` | `auto` | Display language: `auto` (follow editor), `en` (English LTR), or `ar` (Arabic RTL). |
| `aiUsesReport.statusBarMetric` | `total` | Show total tokens, fresh usage (`fresh`), estimated cost (`cost`), request count (`calls`), or rolling 5h burn (`rate5h`). |
| `aiUsesReport.refreshIntervalSeconds` | `120` | Refresh the status bar and sidebar summary. Set to `0` to disable periodic refresh. |
| `aiUsesReport.defaultDays` | `30` | Default CSV period for the sidebar and Command Palette. The dashboard exports its selected period. |
| `aiUsesReport.timezoneOffsetHours` | `null` | Use the system offset or set a UTC offset in hours. |
| `aiUsesReport.pythonPath` | Empty | Optional interpreter path for the fallback scanner. |

### Data handling

The extension reads usage logs at startup and scans model directories when you open the inventory. Reports run on the extension host without a separate HTTP server or analytics service. Session titles and paths may be visible on screen. Review the [privacy guide](https://github.com/mdalhagg/ai_uses_report/blob/main/extension/PRIVACY.md) before sharing screenshots.

تُعالج السجلات على الجهاز الذي يشغّل الإضافة. لا تُرفع بيانات الاستخدام إلى الناشر. قد تظهر عناوين الجلسات ومسارات الملفات في اللوحة، فراجعها قبل مشاركة لقطات الشاشة.
