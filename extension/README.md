# AiUsesReport — إضافة VS Code و Antigravity IDE

إضافة محلية بدون أي خادم مفتوح أو مكتبات خارجية، تعرض معدل استهلاك التوكنز والتكلفة المرجعية وجرد جميع نماذج الذكاء الاصطناعي على جهازك مباشرة داخل المحرر.

## المميزات
- **شريط الحالة السفلي:** يعرض استهلاك اليوم حياً مع تلميح (اليوم، أمس، 7 أيام، الكاش، التكلفة المرجعية).
- **شريط جانبي (Activity Bar):** ملخص سريع + أزرار فتح التقرير الكامل، عرض جميع النماذج، التحديث، وتصدير CSV.
- **لوحة كاملة داخل المحرر (WebviewPanel):** نفس واجهة AiUsesReport العربية RTL (اليوم / أمس / 7 / 30 / 90 يوم، مخطط يومي، ساعات الذروة، خريطة النشاط، النماذج، أعلى الجلسات مع البحث، وجرد جميع نماذج الجهاز).
- **أمان محلي بالكامل:** تتواصل عبر `postMessage` مع `backend/bridge.py` بدون فتح أي منفذ HTTP، وتقرأ البيانات محلياً فقط مع تجاهل مفاتيح الاعتماد.

## التثبيت
حمّل ملف `ai-uses-report-1.1.0.vsix` من [GitHub Releases](https://github.com/mdalhagg/ai_uses_report/releases) ثم ثبّته:

### في VS Code:
```powershell
code --install-extension "ai-uses-report-1.1.0.vsix"
```

### في Antigravity IDE:
```powershell
antigravity-ide --install-extension "ai-uses-report-1.1.0.vsix"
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
- **لا تحتاج تثبيت Python أو أي مكتبات خارجية!** تعمل مباشرة باستخدام محرك `Node.js` + `node:sqlite` + `zstd` المدمج داخل **VS Code** (`Node 24`) و**Antigravity IDE** (`Node 22.21+`).
- يوجد دعم احتياطي تلقائي لـ Python فقط للمحررات القديمة جداً التي لا تتضمن `node:sqlite`.
