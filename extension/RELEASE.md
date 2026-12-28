## تجهيز النشر على VS Code Marketplace و Open VSX (Antigravity IDE)

- تغيير معرّف الناشر إلى `mdalhagg` وتحديث بيانات المتجر في `package.json` و`extension.vsixmanifest`.
- إضافة توثيق ثنائي اللغة (العربية والإنجليزية)، ودليل الخصوصية (`PRIVACY.md`)، وسجل التغييرات (`CHANGELOG.md`)، ولقطات شاشة ببيانات تجريبية.
- تفعيل وظائف النشر التلقائي على **VS Code Marketplace** و**Open VSX** داخل GitHub Actions (مع دعم OIDC Trusted Publishing أو `VSCE_PAT` / `OVSX_PAT`، وتخطٍّ آمن حتى تفعيل بيانات الاعتماد).

## ملاحظة الترقية من `1.2.0`

تغيّر معرّف الإضافة من `mohammed-local.ai-uses-report` إلى `mdalhagg.ai-uses-report`. أزل النسخة السابقة مرة واحدة ثم ثبّت `ai-uses-report-1.2.1.vsix`.
