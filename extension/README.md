# AiUsesReport — إضافة VS Code و Antigravity IDE

إضافة محلية بدون أي خادم مفتوح أو مكتبات خارجية، تعرض معدل استهلاك التوكنز والتكلفة المرجعية وجرد نماذج الذكاء الاصطناعي المكتشفة على جهازك مباشرة داخل المحرر.

## المميزات
- **شريط الحالة السفلي:** يعرض استهلاك اليوم حياً مع تلميح (اليوم، أمس، 7 أيام، الكاش، التكلفة المرجعية).
- **شريط جانبي (Activity Bar):** ملخص سريع + أزرار فتح التقرير الكامل، عرض جميع النماذج، التحديث، وتصدير CSV.
- **لوحة كاملة داخل المحرر (WebviewPanel):** نفس واجهة AiUsesReport العربية RTL (اليوم / أمس / 7 / 30 / 90 يوم، مخطط يومي، ساعات الذروة، خريطة النشاط، النماذج، أعلى الجلسات مع البحث، وجرد جميع نماذج الجهاز).
- **أمان محلي بالكامل:** تتواصل اللوحة عبر `postMessage` مع مضيف الإضافة دون فتح منفذ HTTP. يشغّل المحرر فحص Node.js في عامل خلفي ويتشارك طلبات الفحص المتطابقة.

## التثبيت
حمّل ملف `ai-uses-report-1.2.0.vsix` من [GitHub Releases](https://github.com/mdalhagg/ai_uses_report/releases) ثم ثبّته:

### في VS Code:
```powershell
code --install-extension "ai-uses-report-1.2.0.vsix"
```

### في Antigravity IDE:
```powershell
antigravity-ide --install-extension "ai-uses-report-1.2.0.vsix"
```

*(يمكن أيضاً التثبيت يدوياً من `Extensions` ← `...` ← `Install from VSIX...`.)*

## إعادة البناء (`.vsix`)
```powershell
python -X utf8 extension\build_vsix.py
```

## الإعدادات المتاحة
- `aiUsesReport.pythonPath` — اختياري تماماً؛ لا يُستخدم إلا إذا كان المحرر قديماً بدون دعم `node:sqlite`.
- `aiUsesReport.refreshIntervalSeconds` — فاصل التحديث التلقائي بالثواني (`120` افتراضياً، `0` لإيقافه).
- `aiUsesReport.statusBarMetric` — `total` | `fresh` | `cost` | `calls`.
- `aiUsesReport.defaultDays` — المدة الافتراضية لتصدير CSV (`30`).
- `aiUsesReport.timezoneOffsetHours` — فرق التوقيت عن UTC (أو `null` لتوقيت النظام).

## المتطلبات
- تحتاج الإضافة إلى بيئة المحرر المدمجة مع `node:sqlite` للفحص الأصلي، وإلى `zstd` لقراءة سجلات Codex المضغوطة. يظهر تحذير عند تعذّر قراءة هذه السجلات.
- إذا غاب دعم SQLite، تستخدم الإضافة Python احتياطيًا. يوصى بإصدار 3.14 أو أحدث لدعم السجلات المضغوطة.
- تتوفر أسعار مرجعية مرفقة، ويمكن تخصيصها عبر `~/.ai-uses-report/rates.json`. توضع علامة على التكلفة الجزئية والطلبات غير المسعّرة.
- استخدم `AI_USES_REPORT_MODEL_DIRS` لإضافة مجلدات أوزان قبل تشغيل المحرر. راجع [دليل الأسعار والمسارات](https://github.com/mdalhagg/ai_uses_report#readme).
