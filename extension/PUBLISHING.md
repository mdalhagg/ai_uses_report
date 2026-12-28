# دليل تفعيل النشر التلقائي على المتجرين

سير العمل [`.github/workflows/release.yml`](../.github/workflows/release.yml) جاهز ومفعّل تلقائياً مع كل Tag جديد يبدأ بـ `v*`. حتى لا يفشل الإصدار قبل إعداد حساباتك، يتم تخطّي النشر على كل متجر بأمان ما لم تضف إعداداته أدناه.

---

## 1. VS Code Marketplace

1. افتح [Marketplace Publisher Management](https://marketplace.visualstudio.com/manage) وسجّل الدخول بحساب Microsoft.
2. أنشئ ناشرًا بالمعرّف **`mdalhagg`** (أو غيّر `publisher` في `extension/package.json` إن كان محجوزاً).
3. اختر إحدى الطريقتين (الطريقة الأولى موصى بها):

### أ) النشر الموثوق عبر OIDC (موصى به)
1. من صفحة الناشر على Marketplace افتح **Trusted Publishing** وأضف سياسة لمستودع `mdalhagg/ai_uses_report` وملف سير العمل `.github/workflows/release.yml`.
2. في GitHub افتح **Settings → Secrets and variables → Actions → Variables** وأضف متغيراً:
   - Name: `VSCE_OIDC`
   - Value: `true`

### ب) عبر Personal Access Token (احتياطي)
1. أنشئ Azure DevOps PAT بصلاحية **Marketplace → Manage**.
2. في GitHub افتح **Settings → Secrets and variables → Actions → Secrets** وأضف:
   - Name: `VSCE_PAT`
   - Value: التوكن

---

## 2. Open VSX Registry (Antigravity IDE)

1. أنشئ حساباً في [Eclipse Foundation](https://accounts.eclipse.org/user/register) بنفس اسم مستخدم GitHub.
2. سجّل الدخول إلى [Open VSX](https://open-vsx.org/) عبر GitHub، اربط حساب Eclipse، ووافق على **Publisher Agreement**.
3. **النشر الأول** على Open VSX يتطلب Token (لأن OIDC متاح للتحديثات بعد وجود الإضافة):
   - أنشئ Token من [Open VSX Tokens](https://open-vsx.org/user-settings/tokens).
   - أنشئ مساحة الاسم مرة واحدة:
     ```powershell
     npx ovsx create-namespace mdalhagg -p "<YOUR_OVSX_PAT>"
     ```
   - أضف Secret في GitHub باسم **`OVSX_PAT`** ليقوم GitHub Actions بأول نشر تلقائياً (أو ارفع `.vsix` يدوياً من Open VSX).
4. **بعد النشر الأول (موصى به — OIDC):**
   - من إعدادات Open VSX أضف **Trusted Publisher** لمستودع `mdalhagg/ai_uses_report` وملف `.github/workflows/release.yml`.
   - احذف Secret `OVSX_PAT` من GitHub.
   - أضف Variable في GitHub باسم **`OVSX_OIDC`** وقيمته **`true`**.

---

## 3. إصدار نسخة جديدة مستقبلاً

```powershell
# 1) حدّث version في extension/package.json و extension/CHANGELOG.md و extension/RELEASE.md
# 2) ارفع الكود والوسم:
git add -A
git commit -m "chore: release v1.2.2"
git push origin main
git tag -a v1.2.2 -m "AiUsesReport v1.2.2"
git push origin v1.2.2
```

سيقوم GitHub Actions تلقائياً بـ: تشغيل الاختبارات ← بناء `.vsix` والتحقق منه ← إنشاء GitHub Release ← النشر على VS Code Marketplace ← النشر على Open VSX.
