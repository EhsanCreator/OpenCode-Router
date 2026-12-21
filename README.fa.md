<p align="center">
  <a href="README.md">🇺🇸 English</a> •
  <a href="README.fa.md">🇮🇷 فارسی</a>
</p>

<div align="center">

# OpenCode Router

[![Documentation](https://img.shields.io/badge/docs-GitHub%20Pages-blue.svg)](https://ehsancreator.github.io/OpenCode-Router/)
[![Version](https://img.shields.io/badge/version-v1.0.0-emerald.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Windows%2011%2F10%20%7C%20macOS-blue.svg)]()
[![Node](https://img.shields.io/badge/node-%3E%3D22.12.0-brightgreen.svg)]()
[![Author](https://img.shields.io/badge/author-Ehsan%20Shahriyari-purple.svg)](https://github.com/EhsanCreator)

**کشف خودکار، تست و مسیریابی هوشمند پروکسی برای OpenCode — بدون تغییر شبکه سیستم و با پشتیبانی از چند اسلات هم‌زمان و سوییچ شفاف هنگام خطای 429.**

[مستندات آنلاین](https://ehsancreator.github.io/OpenCode-Router/) •
[ویژگی‌های کلیدی](#ویژگی‌های-کلیدی) •
[نصب سریع](#نصب-سریع) •
[نحوه استفاده](#نحوه-استفاده) •
[تست و اعتبارسنجی](#تست-و-اعتبارسنجی)

</div>

---

<div dir="rtl">

## معرفی

پروژه‌ی **OpenCode Router** یک ابزار متن‌باز برای کشف خودکار نودهای V2Ray/Xray، بررسی سلامت سه‌مرحله‌ای و هدایت ایزوله‌ی ترافیک [OpenCode](https://github.com/anomaly/opencode) روی لینوکس، ویندوز و macOS است.

به‌جای استفاده از VPNهای سیستمی (TUN/TAP) که روی مرورگر، Docker، دیتابیس و SSH تأثیر می‌گذارند، این ابزار فقط در فضای کاربری (user-space) روی پورت‌های محلی `127.0.0.1` اجرا می‌شود و ترافیک OpenCode را از طریق لانچر اختصاصی (`opencode-vpn`) به‌صورت کاملاً ایزوله عبور می‌دهد.

---

## ویژگی‌های کلیدی

- **کشف و پارس خودکار کانفیگ‌ها:** پشتیبانی از **VLESS** (Reality, TLS, WS, gRPC, TCP)، **VMess**، **Trojan** و **Shadowsocks** با حذف موارد تکراری و ذخیره‌سازی در SQLite.
- **پایپ‌لاین تست سه‌مرحله‌ای:**
  1. **مرحله ۱ (TCP):** بررسی سریع دسترس‌پذیری و تأخیر اتصال.
  2. **مرحله ۲ (Proxy Canary):** بالا آوردن پروکسی موقت و گرفتن IP خروجی واقعی.
  3. **مرحله ۳ (OpenCode Prompt):** اجرای یک پرامپت واقعی با مدل رایگان مجاز برای تأیید پاسخ‌دهی.
- **مسیریابی چند-اسلات و ایزوله‌سازی هر Session:** اجرای چند پروسس مجزای Xray روی جفت‌پورت‌های متوالی (`10808/10809`، `10810/10811`، ...) با **IP خروجی یکتا** برای هر session موازی OpenCode.
- **تخصیص هوشمند اسلات (`opencode-vpn`):** به‌صورت پیش‌فرض اسلات آزاد/کم‌بار را برای هر ترمینال انتخاب می‌کند و با `--slot N`، `--port P` و `--auto-slot` نیز قابل کنترل است (فلگ `--auto` مستقیم به OpenCode v2 ارسال می‌شود).
- **استخر آماده‌به‌کار (Hot Standby Pool) و Gateway شفاف ضد-429:** نگهداری نودهای آماده‌به‌کار با IP یکتا و بازپخش خودکار درخواست‌های مدل‌های رایگان هنگام خطای IP-based `HTTP 429` یا قطعی موقت از طریق `/gateway/slot/:slotId/*` بدون متوقف شدن ایجنت (به‌همراه Auto-Resume با `--continue` برای `opencode run`).
- **قرنطینه‌ی ۲۴ ساعته (Cooldown) برای کانفیگ‌ها و IPهای پرشده:** ثبت زمان ریست (`Retry-After` تأییدشده یا پیش‌فرض ۲۴ ساعته) و رد کردن خودکار آن‌ها در `CandidateRanker` تا پایان زمان cooldown.
- **داشبورد وب مدرن (React + Tailwind):** نمایش زنده با SSE، کارت‌های مدیریت اسلات‌ها، وضعیت Hot Standby Pool، تایمرهای ریست IP و تنظیمات Auto-Failover.
- **بدون نیاز به دسترسی Root و بدون تله‌متری:** اجرای کامل در فضای کاربری با فایل‌های کانفیگ دارای مجوز `0600`.

---

## نصب سریع

### لینوکس و macOS

</div>

```bash
git clone https://github.com/EhsanCreator/OpenCode-Router.git
cd OpenCode-Router
npm install
./start.sh
```

<div dir="rtl">

### ویندوز (PowerShell)

</div>

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\install.ps1
powershell -File scripts\windows\start.ps1
```

<div dir="rtl">

---

## نحوه استفاده

پس از بالا آمدن داشبورد در `http://localhost:3000`، می‌توانید یک یا چند اسلات را با **Find Working Connection / Fill N Slots** پر کنید و سپس در ترمینال از `opencode-vpn` استفاده کنید:

</div>

```bash
# تخصیص خودکار اسلات آزاد + فعال‌سازی Failover Gateway شفاف
opencode-vpn

# اتصال به یک اسلات مشخص (مثلاً اسلات ۲ روی HTTP :10811 / SOCKS :10810)
opencode-vpn --slot 2

# انتخاب خودکار اسلات + ارسال مستقیم --auto به OpenCode v2
opencode-vpn --auto-slot --auto

# تعیین مستقیم پورت HTTP بدون ثبت lease
opencode-vpn --port 10811

# اجرای غیرتعاملی (همراه با Auto-Resume در صورت قطع وسط استریم)
opencode-vpn run "Explain TypeScript generics"
```

<div dir="rtl">

---

## معماری پورت‌ها

- **اسلات ۱ (پیش‌فرض):** `SOCKS5: 127.0.0.1:10808` | `HTTP: 127.0.0.1:10809`
- **اسلات‌های بعدی:** جفت‌پورت‌های متوالی (`Slot 2: 10810/10811`، `Slot 3: 10812/10813`، ...) با قابلیت تغییر دستی از API/دیتابیس.
- **پورت‌های رزروشده:** `11700–11749` برای **Hot Standby Pool** و `11800–11899` برای پروب‌های موقت مرحله ۲.
- **گیت‌وی Failover محلی:** مسیر `http://127.0.0.1:<PORT>/gateway/slot/<slotId>/inference/openai/v1` برای بازپخش شفاف خطای `429` روی مدل‌های رایگان OpenCode.

---

## تست و اعتبارسنجی

</div>

```bash
# تست‌های اصلی و امنیتی (سناریوهای A تا G + تست‌های امنیتی)
npm test

# تست‌های پلتفرم و سازگاری Windows / macOS
npm run test:windows

# تست‌های چند-اسلات، lease و مالکیت پروسس روی macOS
npm run test:slots

# تست‌های Hot Standby Pool، cooldown بیست‌وچهارساعته و Failover Gateway
npm run test:gateway

# تست پایپ‌لاین پرسرعت ۳ مرحله‌ای
npx tsx tests/pipeline-speed-tests.ts

# بیلد فرانت‌اند و مستندات
npm run build
npm run docs:build
```

<div dir="rtl">

---

## محدودیت‌های مهم

- این ابزار محدودیت‌های **مبتنی بر IP** (مثل سقف رایگان روزانه‌ی OpenCode) را با سوییچ نود برطرف می‌کند، اما روی **سقف اعتباری اکانت** یا API Key نامعتبر تأثیری ندارد.
- نودهای عمومی رایگان ممکن است پایداری متغیر داشته باشند؛ این موضوع با پایپ‌لاین تست، Hot Standby Pool و Auto-Failover مدیریت می‌شود.

---

## نویسنده و لایسنس

- **نویسنده اصلی:** [Ehsan Shahriyari (@EhsanCreator)](https://github.com/EhsanCreator)
- **مخزن اصلی:** [EhsanCreator/OpenCode-Router](https://github.com/EhsanCreator/OpenCode-Router)
- **مجوز:** [MIT License](LICENSE)

</div>
