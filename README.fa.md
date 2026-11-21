<div dir="rtl">

<div align="center">

<img src="app/icon512.png" width="112" alt="آیکون نت‌فایلز">

# نت‌فایلز (Netfiles)

**مدیر فایل شبکهٔ متن‌باز برای تلویزیون‌های ال‌جی (webOS)**

فایل‌های NAS، رایانه‌ها و فضای ابری‌تان را با ریموت تلویزیون مرور، پخش و مدیریت کنید.<br>
همه‌چیز مستقیم از شبکه خوانده و پخش می‌شود و هیچ فایلی روی تلویزیون کپی نمی‌شود.

[![License: MIT](https://img.shields.io/badge/license-MIT-3fb6a8)](LICENSE)
[![Platform: LG webOS](https://img.shields.io/badge/platform-LG%20webOS-a50034)](#نصب)
[![Root: not required](https://img.shields.io/badge/root-not%20required-success)](#نصب)
[![Languages: 18](https://img.shields.io/badge/languages-18-blue)](#زبان‌ها)
[![Release](https://img.shields.io/github/v/release/hamedafra/netfiles-webos?color=orange)](https://github.com/hamedafra/netfiles-webos/releases/latest)

[English](README.md) · [فارسی](README.fa.md)

<img src="docs/screenshots/13-player-fa.jpg" alt="پخش فیلم با زیرنویس فارسی" width="100%">

</div>

## ویژگی‌ها

**سرورها و شبکه**
- ۱۲ نوع سرور: SMB، FTP، FTPS، SFTP، WebDAV، Nextcloud/ownCloud، S3، DLNA، Google Drive، OneDrive، Dropbox و MEGA ([جزئیات](#سرورهای-پشتیبانی‌شده))
- رایانه‌های SMB و سرورهای رسانهٔ DLNA شبکهٔ خانه را خودش پیدا می‌کند
- روی **تلویزیون‌های بدون روت** (Developer Mode) کار می‌کند: همه‌چیز جاوااسکریپت خالص است و فایل اجرایی جداگانه‌ای ندارد
- ذخیرهٔ سرورها، ورود مهمان/ناشناس و اتصال دوبارهٔ خودکار
- **روشن کردن از راه شبکه (Wake-on-LAN)**: اگر کامپیوتر یا NAS خواب باشد و جواب ندهد، با Magic Packet بیدارش می‌کند (آدرس MAC بعد از اولین اتصال خودکار پر می‌شود)

**فایل‌ها**
- نمای فهرستی و شبکه‌ای، پیش‌نمایش عکس‌ها، مرتب‌سازی بر اساس نام / تاریخ / حجم / نوع، اول پوشه‌ها
- جستجو در **همین پوشه**، **زیرپوشه‌ها** یا **همهٔ پوشه‌ها** (همین پوشه و همهٔ زیرپوشه‌هایش)؛ نتیجه‌ها همزمان با جستجو نمایش داده می‌شوند
- کپی و انتقال بین هر دو سروری (حتی از SMB به Google Drive)، تغییر نام، حذف، پوشه و فایل تازه، رفتن به پوشه
- انتخاب چندتایی و انتقال در پس‌زمینه با نمایش پیشرفت
- نمایش فایل‌های متنی مثل `.txt`، `.srt`، `.nfo` و `.log`

**ویدیو و موسیقی**
- پخش با پخش‌کنندهٔ سخت‌افزاری خود تلویزیون و **جلو و عقب بردن** روی شبکه (استریم با HTTP Range)
- نوار کنترل شبیه Owlfiles: سرعت، زیرنویس، صدا، قبلی / ۱۵ ثانیه عقب / پخش / ۱۵ ثانیه جلو / بعدی، فهرست پخش، تکرار
- تکرار خاموش / همه / همین فایل / تصادفی؛ قبلی و بعدی بر اساس **همان ترتیب مرتب‌سازی پوشه** کار می‌کنند، یا بر اساس نتیجه‌های جستجو اگر فیلم از جستجو پخش شده باشد
- زیرنویس `.srt`، `.vtt` و `.ass` / `.ssa` کنار ویدیو، به‌طور خودکار؛ اندازه، پس‌زمینه و تأخیر قابل تنظیم؛ زیرنویس‌های قدیمی فارسی با کدگذاری **Windows-1256** هم درست نمایش داده می‌شوند
- **زیرنویس‌های داخل فایل**: زیرنویس متنی (SRT/ASS/WebVTT) و زیرنویس تصویری بلوری (**PGS**) در MKV، و زیرنویس متنی در MP4 — مستقیم از فهرست خود فایل خوانده می‌شوند، پس حتی در یک ریماکس ۹۰ گیگی هم فوری نمایش داده می‌شوند
- **صدای DTS روی تلویزیون‌های بدون DTS**: تلویزیون‌های ال‌جی صدای DTS را پخش نمی‌کنند (فیلم بی‌صدا پخش می‌شود). نت‌فایلز صدای DTS، DTS-HD MA و DTS:X فایل‌های MKV را هنگام پخش به **Dolby Digital 5.1** تبدیل می‌کند — چیزی کپی یا ذخیره نمی‌شود، تصویر دست نمی‌خورد و جلو و عقب بردن هم کار می‌کند (در تنظیمات قابل خاموش کردن است)
- ادامهٔ پخش از جایی که متوقف شده بود (بپرس / همیشه / هرگز)؛ ویدیوها بعد از تمام شدن (یا دستی) **دیده‌شده** علامت می‌خورند و نیمه‌دیده‌ها نوار پیشرفت دارند
- تنظیم **زبان زیرنویس** (خودکار، هیچ‌کدام، یا یک زبان) و روشن شدن خودکار **زیرنویس اجباری (Forced)**

**عکس‌ها**
- نمایش تمام‌صفحه و نمایش خودکار (اسلایدشو)
- اندازهٔ صفحه، پر کردن صفحه، اندازهٔ واقعی (۱۰۰٪) و بزرگ‌نمایی تا ۸۰۰٪
- جابه‌جایی در تصویر با کلیدهای جهت هنگام بزرگ‌نمایی؛ بزرگ‌نمایی با **CH +/−** (اختیاری)

**رابط کاربری**
- طراحی‌شده برای ریموت: کلیدهای جهت، OK، BACK و دکمه‌های رنگی؛ با نشانگر و چرخ Magic Remote هم کار می‌کند
- صفحه‌کلید فقط وقتی باز می‌شود که روی یک فیلد OK بزنید
- [۱۸ زبان](#زبان‌ها)، از جمله فارسی و عربی راست‌به‌چپ، با تاریخ شمسی و ارقام فارسی
- تنظیمات فایل‌های پنهان، پرسیدن پیش از حذف، آخرین پوشه، جستجوی شبکه، پخش، زیرنویس، عکس و موارد دیگر

**حریم خصوصی**
- بدون حساب کاربری، بدون جمع‌آوری اطلاعات و بدون تبلیغ
- برنامه مستقیم با سرورهای شما ارتباط دارد و رمزها و توکن‌ها روی تلویزیون می‌مانند
- سرویس داخلی فقط روی `127.0.0.1` در دسترس است (صفحهٔ ورود با گوشی فقط هنگام ورود به Google Drive یا Dropbox در شبکهٔ خانه باز می‌شود)

## سرورهای پشتیبانی‌شده

| نوع | سرورهای رایج | توضیح |
|---|---|---|
| **SMB** نسخهٔ ۲.۰.۲ تا ۳.۱.۱ | ویندوز، مک، Samba/لینوکس، Synology، QNAP، مودم‌ها | NTLMv2، امضا، رمزگذاری، فهرست پوشه‌های اشتراکی، ورود مهمان |
| **FTP / FTPS** | NAS، FileZilla Server، vsftpd، ProFTPD | TLS صریح و ضمنی، MLSD/LIST، حالت Passive |
| **SFTP** | هر سرور SSH (لینوکس، رزبری‌پای، NAS) | ورود با رمز و keyboard-interactive |
| **WebDAV** | Synology، QNAP، Apache، IIS، Nginx | احراز هویت Basic و Digest |
| **Nextcloud / ownCloud** | Nextcloud، ownCloud | WebDAV با آدرس درست که خودکار ساخته می‌شود |
| **S3** | Amazon S3، MinIO، Wasabi، Backblaze B2، Cloudflare R2 | امضای V4، آپلود چندبخشی، فهرست باکت‌ها |
| **DLNA / UPnP** | Plex، Jellyfin، Emby، MiniDLNA، Serviio و سرورهای رسانهٔ NAS | فقط‌خواندنی؛ خودکار پیدا می‌شود |
| **Google Drive** | My Drive و *Shared with me* | فایل‌های Google Docs به‌صورت PDF باز می‌شوند |
| **OneDrive** | OneDrive شخصی و سازمانی | ورود با کد در microsoft.com/devicelogin |
| **Dropbox** | حساب‌های شخصی | |
| **MEGA** | mega.nz | انتقال با رمزگذاری سرتاسری |

## تصاویر

<table>
<tr>
<td width="50%"><img src="docs/screenshots/12-persian.png" alt="رابط فارسی"><br><sub>رابط فارسی راست‌به‌چپ با تاریخ شمسی</sub></td>
<td width="50%"><img src="docs/screenshots/02-grid.png" alt="نمای شبکه‌ای"><br><sub>نمای شبکه‌ای</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/03-photos.jpg" alt="عکس‌ها"><br><sub>پیش‌نمایش عکس‌ها</sub></td>
<td><img src="docs/screenshots/05-player.jpg" alt="پخش‌کننده"><br><sub>پخش‌کننده با زیرنویس</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/06-zoom.jpg" alt="بزرگ‌نمایی عکس"><br><sub>بزرگ‌نمایی عکس</sub></td>
<td><img src="docs/screenshots/07-search.png" alt="جستجو"><br><sub>جستجو در پوشه و همهٔ زیرپوشه‌ها</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/08-protocols.png" alt="انواع سرور"><br><sub>افزودن سرور</sub></td>
<td><img src="docs/screenshots/09-cloud.png" alt="ورود به فضای ابری"><br><sub>ورود به فضای ابری با گوشی</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/10-settings.png" alt="تنظیمات"><br><sub>تنظیمات</sub></td>
<td><img src="docs/screenshots/11-languages.png" alt="زبان‌ها"><br><sub>۱۸ زبان</sub></td>
</tr>
</table>

<sub>در تصاویر از فیلم‌های متن‌باز بنیاد بلندر، <i>Big Buck Bunny</i> و <i>Sintel</i>، به‌عنوان محتوای نمایشی استفاده شده است (بخش <a href="#منابع">منابع</a>).</sub>

## نصب

فایل `com.hamedafra.netfiles_<version>_all.ipk` را از [آخرین نسخه](https://github.com/hamedafra/netfiles-webos/releases/latest) دانلود کنید.

### روش ۱ — Developer Mode (بدون نیاز به روت)

1. در [webostv.developer.lge.com](https://webostv.developer.lge.com/) یک حساب رایگان بسازید.
2. روی تلویزیون، برنامهٔ **Developer Mode** را از LG Content Store نصب کنید، وارد شوید، **Dev Mode Status** را روشن کنید و بگذارید تلویزیون دوباره راه‌اندازی شود.
3. فایل IPK را از یک رایانه در همان شبکه نصب کنید، با یکی از این دو:
   - [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop): تلویزیون را اضافه کنید، بعد *Apps → Install* و فایل IPK را انتخاب کنید؛ یا
   - ابزار خط فرمان ال‌جی:

</div>

```bash
npm install -g @webos-tools/cli
ares-setup-device            # add the TV (IP address and passphrase from the Developer Mode app)
ares-install -d <tv-name> com.hamedafra.netfiles_0.3.0_all.ipk
```

<div dir="rtl">

4. **Netfiles** را از فهرست برنامه‌های تلویزیون باز کنید.

> زمان Developer Mode محدود است (برنامهٔ Developer Mode زمان باقی‌مانده را نشان می‌دهد). آن را در همان برنامه یا با Dev Manager تمدید کنید؛ اگر تمام شود، برنامه‌هایی که این‌طور نصب شده‌اند حذف می‌شوند.

### روش ۲ — تلویزیون‌های روت‌شده (Homebrew Channel)

روی تلویزیونی که با [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel) روت شده، همان فایل IPK را با Dev Manager یا `ares-install` نصب کنید. در این حالت برنامه برای همیشه نصب می‌ماند.

### نیازمندی‌ها

- تلویزیون ال‌جی با webOS. روی webOS 25 (OLED مدل ۲۰۲۵) ساخته و آزمایش شده؛ انتظار می‌رود روی webOS 6 (مدل ۲۰۲۱) به بعد هم کار کند. نسخه‌های قدیمی‌تر آزمایش نشده‌اند.
- قالب‌های ویدیو و صدایی که پخش می‌شوند به پخش‌کنندهٔ خود تلویزیون بستگی دارد (در بیشتر مدل‌های جدید: MP4، MKV، TS، H.264، HEVC، AAC، AC-3 و…).

## کار با ریموت

| کلید | در فهرست فایل‌ها | در پخش‌کننده | در عکس‌ها |
|---|---|---|---|
| **OK** | باز کردن / پخش | مکث / پخش، یا زدن دکمهٔ انتخاب‌شده | شروع / توقف نمایش خودکار |
| **نگه داشتن OK** یا 🔴 **قرمز** | گزینه‌ها (تغییر نام، کپی، انتقال، حذف، مشخصات) | زیرنویس | منوی بزرگ‌نمایی |
| 🟢 **سبز** | انتخاب چند مورد | — | اندازهٔ صفحه ← پر کردن ← ۱۰۰٪ |
| 🟡 **زرد** | نما و مرتب‌سازی | — | — |
| 🔵 **آبی** | جستجو | — | — |
| **◀ ▶** | نوار کناری / حرکت در نمای شبکه‌ای | جلو و عقب (با نگه داشتن سریع‌تر)، یا حرکت بین دکمه‌ها | عکس قبلی / بعدی، یا جابه‌جایی در حالت بزرگ‌نمایی |
| **▲ ▼** | حرکت | نمایش کنترل‌ها / نوار پیشرفت | جابه‌جایی در حالت بزرگ‌نمایی |
| **CH + / CH −** | صفحهٔ بالا / پایین | ویدیوی بعدی / قبلی | بزرگ‌تر / کوچک‌تر (اختیاری) |
| **BACK** | پوشهٔ بالاتر | پنهان کردن کنترل‌ها، بعد بستن | خروج از بزرگ‌نمایی، بعد بستن |

## سرویس‌های ابری

Google Drive، OneDrive و Dropbox فقط به برنامه‌های ثبت‌شده اجازهٔ ورود می‌دهند. دو راه دارد:

- **کلید داخلی:** سازندهٔ برنامه یک بار برنامه را ثبت می‌کند و شناسه‌ها را در [`src/server/cloud/keys.js`](src/server/cloud/keys.js) می‌گذارد. راهنمای قدم‌به‌قدم: [docs/cloud-setup.md](docs/cloud-setup.md).
- **کلید خودتان:** سرویس را انتخاب کنید، **استفاده از کلید برنامهٔ خودم** را بزنید، کد QR را اسکن کنید و کلید را در گوشی وارد کنید. نیازی به ساختن دوبارهٔ برنامه نیست و محدودیت ۱۰۰ کاربر Google هم پیش نمی‌آید.

برای ورود هیچ‌وقت لازم نیست روی تلویزیون رمز تایپ کنید: OneDrive یک کد برای microsoft.com/devicelogin نشان می‌دهد؛ Google Drive و Dropbox یک کد QR نشان می‌دهند که صفحهٔ ورود را در گوشی باز می‌کند. MEGA با ایمیل و رمز کار می‌کند.

## ساختن از روی کد

</div>

```bash
git clone https://github.com/hamedafra/netfiles-webos.git
cd netfiles-webos
npm install
node tools/build.js            # → com.hamedafra.netfiles_<version>_all.ipk
```

<div dir="rtl">

اجرای نسخهٔ توسعه روی رایانه (رابط کاربری در مرورگر و سرویس روی Node.js):

</div>

```bash
node tools/build.js --no-ipk && node src/dev.js
# open http://127.0.0.1:7791/app/index.html
```

<div dir="rtl">

آزمون‌ها:

</div>

```bash
npm test                                             # unit tests + language packs
node test/backend-contract.js '<connection json>'    # any backend against a live server
node test/smb-login.js <host> <user>                 # SMB login diagnostics (hidden password prompt)
node test/mega-login.js                              # MEGA end-to-end test with your account
```

<div dir="rtl">

## نحوهٔ کار

- **برنامهٔ وب** (`app/`) رابط کاربری است و از طریق یک API کوچک روی `127.0.0.1` که با یک توکن تصادفی محافظت می‌شود، با **سرویس جاوااسکریپت** (`src/`) حرف می‌زند.
- سرویس همهٔ پروتکل‌ها را با جاوااسکریپت پیاده می‌کند، از جمله یک **کلاینت کامل SMB 2/3** با NTLMv2، امضا و رمزگذاری (`src/smb/`). به همین دلیل داخل محیط محدود تلویزیون بدون روت اجرا می‌شود.
- فایل‌ها به‌صورت تکه‌های موازی خوانده و به‌شکل استریم HTTP Range به پخش‌کنندهٔ خود تلویزیون داده می‌شوند؛ پس جلو و عقب بردن یک فیلم بزرگ روی NAS بلافاصله انجام می‌شود و چیزی روی تلویزیون نوشته نمی‌شود.
- هر پروتکل یک بک‌اند با یک رابط مشترک کوچک است ([`CONTRACT.md`](src/server/backends/CONTRACT.md)) و همه از یک آزمون مشترک عبور می‌کنند.
- **تبدیل DTS** (`src/server/media/`): نسخهٔ جاوااسکریپتی دیکودر DTS و انکودر AC-3 از FFmpeg (خروجی دیکودر بیت‌به‌بیت با FFmpeg یکی است). هنگام پخش، هر بلوک DTS دیکود و صدایش در همان فضا به AC-3 انکود می‌شود؛ جای خالی با عنصر Void پر می‌شود، پس اندازه و جای همهٔ عنصرها ثابت می‌ماند و درخواست‌های Range درست کار می‌کنند.
- **زیرنویس داخلی**: فهرست Cues در MKV (یا جدول نمونه‌ها در MP4) جای دقیق هر خط زیرنویس را می‌دهد، پس سرویس فقط همان چند کیلوبایت را می‌خواند. زیرنویس تصویری PGS دیکود و روی بوم (canvas) بالای تصویر کشیده می‌شود.

## محدودیت‌ها

- **DLNA** فقط‌خواندنی است (خود DLNA این‌طور طراحی شده).
- **NFS** پشتیبانی نمی‌شود: بیشتر سرورهای NFS فقط از پورت‌های ممتاز اتصال می‌پذیرند که برنامه‌های تلویزیون بدون روت به آن‌ها دسترسی ندارند.
- حساب‌های **MEGA** با ورود دومرحله‌ای هنوز پشتیبانی نمی‌شوند.
- **Google Drive** با کلید داخلی، تا وقتی برنامه تأیید نشده، از طرف Google به ۱۰۰ کاربر محدود است؛ با کلید خودتان این محدودیت نیست.
- پخش را پخش‌کنندهٔ خود تلویزیون انجام می‌دهد؛ پس کدک‌هایی که تلویزیون پشتیبانی نمی‌کند پخش نمی‌شوند. DTS استثناست و تبدیل می‌شود (در فایل‌های MKV؛ DTS در MP4 یا TS هنوز تبدیل نمی‌شود).
- زیرنویس داخلی فایل‌هایی که فهرست ندارند فقط تا حجم ۴ گیگ خوانده می‌شود؛ زیرنویس تصویری دی‌وی‌دی (VobSub) پشتیبانی نمی‌شود.

## زبان‌ها

English، فارسی، العربية، Deutsch، Español، Français، हिन्दी، Bahasa Indonesia، Italiano، 日本語، 한국어، မြန်မာ، Português، Русский، ไทย، Türkçe، Tiếng Việt، 简体中文.

ترجمه‌ها در [`app/src/lang/`](app/src/lang) هستند و `node tools/check-lang.js` کامل بودن هر فایل زبان را بررسی می‌کند. اصلاح ترجمه‌ها با کمال میل پذیرفته می‌شود.

## منابع

- محتوای نمایشی تصاویر: *Big Buck Bunny* (۲۰۰۸) و *Sintel* (۲۰۱۰) © بنیاد بلندر — [peach.blender.org](https://peach.blender.org/)، [durian.blender.org](https://durian.blender.org/) — با مجوز [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). عنوان‌های دیگر کتابخانهٔ نمایشی نام فیلم‌های متن‌باز بلندر با فایل‌های خالی هستند.
- قلم [وزیرمتن](https://github.com/rastikerdar/vazirmatn) از صابر راستی‌کردار (مجوز SIL Open Font).
- دیکودر DTS و انکودر AC-3 در `src/server/media/` (`dca.js`، `dca-tables.js`، `ac3enc.js`) برگرفته از کد [FFmpeg](https://ffmpeg.org/) هستند و مجوزشان [LGPL 2.1 یا بالاتر](LICENSE.LGPL) است.
- [ssh2](https://github.com/mscdex/ssh2) (MIT)، [megajs](https://github.com/qgustavor/mega) (MIT)، [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT)، [esbuild](https://esbuild.github.io/) (MIT)، [@webos-tools/cli](https://github.com/webos-tools/cli) (Apache-2.0).

نت‌فایلز هیچ ارتباطی با شرکت ال‌جی یا سرویس‌هایی که به آن‌ها وصل می‌شود ندارد. همهٔ علامت‌های تجاری متعلق به صاحبانشان است.

## مجوز

[MIT](LICENSE) © 2026 Hamed Afra، به‌جز فایل‌های برگرفته از FFmpeg که در بخش منابع آمده‌اند و مجوزشان [LGPL-2.1 یا بالاتر](LICENSE.LGPL) است.

</div>
