# AiUsesReport privacy guide

This page covers the AiUsesReport extension for VS Code and Antigravity IDE. The extension processes reports on the machine running the editor's extension host. In a remote development session, that can be a different machine from the one displaying the editor.

## What runs automatically

After editor startup, AiUsesReport scans for usage data and displays a status bar summary. The summary refreshes every 120 seconds by default. Set `aiUsesReport.refreshIntervalSeconds` to `0` to stop periodic summary scans. The initial scan still runs. The dashboard has its own refresh control, which defaults to manual. Disable the extension to stop all scans.

## What the extension reads

- **Token usage.** The scanner opens Antigravity conversation databases for reading and parses Codex session logs, including archives. These files can contain conversations. The scanner extracts timestamps, request and session IDs, model identifiers and token counts. It can also read T3 Code's session titles, provider metadata and locally cached model information. Titles may contain text from a prompt.
- **Cost estimates.** The scanner reads the bundled rate table, optional T3 rates and any user overrides in `~/.ai-uses-report/rates.json`.
- **Model inventory.** Opening the inventory scans model directories, file metadata, configuration files, manifests and indexes. Sources include Ollama, LM Studio, Hugging Face, T3 Code, Codex, Qwen Code usage records and MiniMax configuration. The scanner reads the MiniMax configuration to identify model names. It checks known tool directories for signs of installation. Additional search locations can come from environment variables such as `AI_USES_REPORT_MODEL_DIRS`.

The extension does not modify these source logs, databases or model files. It does not require AI provider credentials, send usage data to the publisher, collect analytics or start an HTTP server. The webview exchanges data with the extension host using editor messages. The editor handles extension installation, updates and any remote connection.

## What remains visible or saved

The scanner caches extracted usage metadata in memory. The dashboard can show session titles, identifiers, model names, file paths, scan warnings and cost estimates. Check these details before sharing a screenshot. The dashboard may store a theme preference in webview storage.

**Copy summary** writes aggregate figures to the clipboard when you select it. **Export CSV** saves daily totals, cost and pricing coverage, and warning counts to a location you choose. The CSV excludes conversation text, session titles and file paths. Clipboard history and synced or shared folders may make exported information available elsewhere. Manage those copies using your operating system or storage service.

For questions, [open an issue](https://github.com/mdalhagg/ai_uses_report/issues) with a minimal example. Please remove private paths, account details, credentials and conversation content first.

## الخصوصية بالعربية

تعالج الإضافة بيانات الاستخدام على الجهاز الذي يشغّل مضيف الإضافات. قد يكون هذا جهازًا بعيدًا عند الاتصال ببيئة تطوير عن بُعد. تقرأ الإضافة سجلات الجلسات وبيانات النماذج والأسعار، وقد تُظهر عناوين المحادثات ومسارات الملفات. يبدأ جرد الأوزان عند فتح تبويب النماذج.

يعمل فحص الملخص عند بدء المحرّر ويتكرر كل 120 ثانية افتراضيًا. يوقف ضبط `aiUsesReport.refreshIntervalSeconds` على `0` التحديث الدوري فقط. يمكنك تعطيل الإضافة لإيقاف كل عمليات الفحص.

لا ترفع الإضافة سجلاتك إلى الناشر ولا ترسل بيانات تحليلية. تحفظ بيانات الاستخدام المستخرجة مؤقتًا في الذاكرة. عند اختيار النسخ أو التصدير، ينتقل الملخص إلى الحافظة أو تُحفظ الإجماليات اليومية في ملف CSV بالمكان الذي تختاره. راجع لقطات الشاشة وموقع حفظ الملفات قبل مشاركتها.
