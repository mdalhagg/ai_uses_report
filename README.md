# AiUsesReport

تطبيق ويب محلي (بدون أي مكتبات خارجية) لعرض معدل استهلاك التوكنز والتكلفة المرجعية عبر:
- **Antigravity** (تطبيق سطح المكتب، IDE، CLI، ACP، و T3 Code)
- **Codex** (ملفات `.jsonl` و `.jsonl.zst` في `~/.codex/sessions`)

## التشغيل السريع
انقر نقرتين على `start.cmd` أو شغّل من الطرفية:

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
- `GET /api/models` — جرد جميع نماذج الذكاء الاصطناعي على الجهاز (أوزان محلية، نماذج مُستخدَمة تاريخياً، وكتالوجات الأدوات)
- `GET /api/export.csv?days=30&provider=all` — تصدير جدول الاستهلاك اليومي (CSV متوافق مع Excel)

## الهيكل
- `server.py` — خادم HTTP محلي (Python stdlib فقط)
- `backend/scanner.py` — قارئ سجلات SQLite وJSONL/ZST مع إزالة التكرار والتسعير المرجعي
- `backend/inventory.py` — مكتشف جميع نماذج الجهاز المحلية والكتالوجات والأدوات المثبّتة
- `static/` — واجهة عربية RTL متجاوبة (وضع فاتح/داكن، رسوم SVG تفاعلية، بحث وفرز، تصدير CSV)
- `start.cmd` — مشغّل Windows بنقرة واحدة

## الإضافة لـ VS Code و Antigravity IDE
حمّل ملف `ai-uses-report-1.1.0.vsix` من صفحة [Releases](https://github.com/mdalhagg/ai_uses_report/releases) (أو ابنِه محلياً عبر `python -X utf8 extension\build_vsix.py`) ثم ثبّته بدون حاجة لـ Python:

```powershell
# VS Code
code --install-extension "ai-uses-report-1.1.0.vsix"

# Antigravity IDE
antigravity-ide --install-extension "ai-uses-report-1.1.0.vsix"
```

## ملاحظات
- لا يُرفع أي ملف أو سجل خارج جهازك.
- الأسعار التقديرية تُقرأ من `~/.t3/userdata/usage-model-rates.json` كمكافئ تقديري لـ API وليست فاتورة اشتراك فعلية.
