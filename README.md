# AiUsesReport

تطبيق ويب محلي (بدون أي مكتبات خارجية) بواجهة **ثنائية اللغة (العربية RTL / الإنجليزية LTR)** لعرض معدل استهلاك التوكنز والتكلفة المرجعية عبر:
- **Antigravity** (تطبيق سطح المكتب، IDE، CLI، ACP، و T3 Code)
- **Codex** (ملفات `.jsonl` و `.jsonl.zst` في `~/.codex/sessions`)
- **Claude Code** (ملفات `.jsonl` في `~/.claude/projects` مع دعم `CLAUDE_CONFIG_DIR`)
- **DeepSeek Harness** (ملفات `.jsonl.zstd` و`.jsonl` متعددة الإطارات في `~/.dsh/sessions` مع دعم `DSH_HOME`)

## التشغيل السريع
للموقع استخدم Python 3.10 أو أحدث، ويفضّل 3.14 أو أحدث لقراءة الملفات المضغوطة عبر `compression.zstd`. انقر نقرتين على `start.cmd` أو شغّل من الطرفية:

```powershell
python server.py --open
```

يعمل الموقع محلياً فقط على `http://127.0.0.1:8787` (أو أقرب منفذ متاح تلقائياً). لإيقافه اضغط `Ctrl+C` في نافذة الطرفية.

## خيارات التشغيل
```powershell
python server.py --port 9000 --open   # تحديد منفذ مخصص
python server.py --tz-offset 3        # تحديد فرق التوقيت عن UTC
```

## واجهات البرمجة المحلية (API)
- `GET /api/health` — حالة الخادم والمصادر المكتشفة
- `GET /api/stats?days=30&provider=all` — بيانات تقرير الاستهلاك (JSON)
- `GET /api/models` — جرد النماذج المكتشفة على الجهاز (أوزان محلية، نماذج مُستخدَمة تاريخياً، وكتالوجات الأدوات)
- `GET /api/export.csv?days=30&provider=all` — تصدير جدول الاستهلاك اليومي (CSV متوافق مع Excel)

## الهيكل
- `server.py` — خادم HTTP محلي (Python stdlib فقط)
- `backend/scanner.py` — قارئ سجلات SQLite وJSONL/ZST مع إزالة التكرار والتسعير المرجعي
- `backend/inventory.py` — مكتشف نماذج الجهاز المحلية والكتالوجات والأدوات المثبّتة
- `static/` — واجهة ثنائية اللغة (العربية RTL / الإنجليزية LTR، وضع فاتح/داكن، رسوم SVG تفاعلية، معدل 5/24 ساعة، توزيع المشاريع، تصدير CSV وHTML للطباعة)
- `start.cmd` — مشغّل Windows بنقرة واحدة

## الإضافة لـ VS Code و Antigravity IDE
حمّل ملف `ai-uses-report-1.3.1.vsix` من صفحة [Releases](https://github.com/mdalhagg/ai_uses_report/releases) (أو ابنِه محلياً عبر `python -X utf8 extension\build_vsix.py`) ثم ثبّته. تعمل الإضافة في المحررات الحديثة دون تثبيت Python. راجع [متطلبات الإضافة](extension/README.md) و[دليل النشر على المتجرين](extension/PUBLISHING.md):

```powershell
# VS Code
code --install-extension "ai-uses-report-1.3.1.vsix"

# Antigravity IDE
antigravity-ide --install-extension "ai-uses-report-1.3.1.vsix"
```

## الجديد في 1.3.1

- إضافة **DeepSeek Harness** (`~/.dsh/sessions/**/*.jsonl.zstd` مع دعم `DSH_HOME`) كمزوّد أساسي بجانب **Antigravity** و**Codex** و**Claude Code**.
- دعم فك ضغط ملفات **Zstandard متعددة الإطارات** في محرّك Node.js (`decompressZstdAll`) لضمان قراءة جميع أحداث DeepSeek Harness بدقة مطابقة لمحرّك Python.
- إضافة شريط **المزوّدين الأربعة** (`كل المزوّدين · Antigravity · Codex · Claude Code · DeepSeek`) أعلى الواجهة الرئيسية وفي الشريط الجانبي مع عمود `deepseek_total` في CSV.

## الجديد في 1.3.0

- دعم **العربية (RTL) والإنجليزية (LTR)** مع زر تبديل فوري `EN / ع` وإعداد `aiUsesReport.language` (`auto | ar | en`).
- إضافة دعم **Claude Code** (`~/.claude/projects/**/*.jsonl` و`CLAUDE_CONFIG_DIR`) مع دمج لقطات البث المكررة وإظهاره في جميع الرسوم والفلاتر وملف CSV.
- إضافة شريط **معدل الاستهلاك المتدحرج (5 ساعات / 24 ساعة)** ومقارنة وتيرة آخر 7 أيام بالأسبوع السابق.
- إضافة لوحة **استهلاك المشاريع** (مستخلصة من `cwd` في Codex وClaude Code ومن مشاريع T3 Code).
- إضافة **تصدير تقرير HTML/PDF قابل للطباعة** بصفحة واحدة يحترم اللغة والفترة والمزوّد وطريقة الحساب.
- ترقية الشريط الجانبي بأقسام قابلة للطي (`<details open>`)، أشرطة توزيع الوكلاء، معدل 5 ساعات، وأهم المشاريع، وإضافة خيار `rate5h` لشريط الحالة.

## دقة التقرير في 1.2.0

- يُحتسب أول طلب في كل ملف Codex من `last_token_usage` لمنع تكرار رصيد الجلسة الأصلية عند تفرّعها. تُحسب الطلبات التالية من فروق العدادات، وتُستبعد الأحداث المكررة بين الأرشيف والسجلات النشطة.
- يسبق البحث والفرز تقسيم الجلسات إلى صفحات. يعتمد تاريخ آخر استخدام على أحداث النموذج نفسه. تفصل لوحة الجرد بين الأوزان المتاحة، وملفات التعريف وحدها، والاستخدام الناجح، والمحاولات الفاشلة.
- يطابق التصدير فترة اللوحة والمزوّد. مثال لتصدير أمس فقط `GET /api/export.csv?provider=codex&period=yesterday`. القيم المدعومة هي `today` و`yesterday` و`week` و`month` و`quarter`. عند حذف `period` يُستخدم `days`. يمكن تمرير `tz` لفرق التوقيت بالساعات.
- قد يكون الإجمالي جزئيًا عند ظهور تحذيرات القراءة، ومنها غياب دعم `zstd`. تتضمن الاستجابة `warnings`، ويحتوي CSV على `scan_warnings` لعدد التنبيهات.
- تعمل الإضافة في عامل خلفي. يخزّن المحرّكان في الذاكرة بيانات الاستخدام المستخرجة من الملفات غير المتغيّرة، ويعيدان قراءة الملف عند تغيّر بصمته أو سجل SQLite المؤقت WAL.

### جرد الأوزان

يمكنك تحديد مجلدات إضافية عبر متغير البيئة `AI_USES_REPORT_MODEL_DIRS`، مفصولة بـ `;` في Windows أو `:` في Linux وmacOS، ثم إعادة تشغيل الموقع أو المحرر. تُقرأ كذلك `OLLAMA_MODELS` و`HF_HOME` و`HF_HUB_CACHE`. يتوقف البحث العام عند ستة مستويات ويستبعد مجموعات الأوزان الأصغر من 10 MiB. لا يضمن الجرد اكتشاف كل نموذج في أي مكان على الجهاز.

### الأسعار والخصوصية
- لا يُرفع أي ملف أو سجل خارج جهازك.
- السعر تقدير مرجعي لا يشمل الاشتراكات أو تكلفة الأدوات أو تخزين الكاش. عند غياب أسعار لبعض الطلبات يظهر مجموع جزئي. إذا لم يتوفر سعر لأي طلب تصبح `cost_usd` و`savings_usd` بقيمة `null` ويترك CSV الخليتين فارغتين. راجع `unpriced_calls` و`pricing_status` في CSV.
- تُحمّل الأسعار محليًا من ملف T3 الاختياري، ثم [الأسعار المرفقة](backend/rates.json)، ثم `~/.ai-uses-report/rates.json`. يحل التعريف الأخير محل السابق للمفتاح نفسه. لا تُرسل السجلات لجلب الأسعار.
- اعتمدت لقطة 28 ديسمبر 2026 على أسعار النص القياسية المنشورة لدى [OpenAI](https://developers.openai.com/api/docs/pricing) و[Google](https://ai.google.dev/gemini-api/docs/pricing) و[Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)، وأقصر مدة كتابة كاش مسعّرة. الأسعار قابلة للتغيّر وتغطي نماذج مختارة فقط.
- لإضافة نموذج محليًا، احفظ ملف JSON بالبنية التالية. الأرقام توضيحية بالدولار لكل توكن، واستخدم معرّف النموذج الظاهر في التقرير.

```json
{
  "document": {
    "example-model": {
      "input_cost_per_token": 0.000001,
      "output_cost_per_token": 0.000005,
      "cache_read_input_token_cost": 0.0000001,
      "cache_creation_input_token_cost": 0.00000125
    }
  }
}
```

## الاختبارات والبناء

تستخدم الاختبارات سجلات مصطنعة وSQLite وملفات مؤقتة. يعمل سير GitHub Actions مع Python 3.14 وNode.js 24. يشترك المحرّكان في [تعريف الحقول والموديلات والفترات](backend/report-schema.json)، وتتحقق الاختبارات من الحسابات المتوقعة ومن تطابق النتائج.

```sh
python -B -m unittest discover -s tests -v
node --test tests/*.test.js
python extension/build_vsix.py
python extension/verify_vsix.py
```
