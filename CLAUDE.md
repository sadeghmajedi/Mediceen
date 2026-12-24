# CLAUDE.md — mediceen

راهنمای این ریپو برای Claude Code. mediceen اپ مدیریت داروهای منزل صادق ماجدی است: موجودی، تاریخ انقضا، کاربرد، یادآوری مصرف و کسر خودکار از موجودی؛ مشترک بین صادق و همسرش.
آدرس: https://sadeghmajedi.github.io/Mediceen/

## ۱. ساختار فایل‌ها
```
index.html          کل markup + CSS + JS اپ (تک فایل، بدون build)
sw.js               Service Worker: کش آفلاین + دریافت Push و کلیک اعلان
manifest.json       PWA manifest
version.json        {"version","date"} برای تشخیص آپدیت
icon.svg, icon-192.png, apple-touch-icon.png   آیکون «س» روی کپسول دورنگ
fonts/vazirmatn.woff2   Vazirmatn متغیر (OFL) — محلی، تا آفلاین کار کند
worker/worker.js    Cloudflare Worker: همگام‌سازی (D1) + ارسال یادآوری (Cron + Web Push)
worker/SETUP.md     راهنمای فارسی راه‌اندازی Cloudflare برای صادق
```

## ۲. نسخه — سه جا، همیشه با هم
1. `index.html` → `var CURRENT_VERSION = 'X.Y.Z';`
2. `sw.js` → `const CACHE = 'mediceen-vX.Y.Z';`
3. `version.json` → `"version"`
برچسب نسخه در تنظیمات در runtime از `CURRENT_VERSION` پر می‌شود (hardcode نکن).
`worker/worker.js` نسخهٔ جدا ندارد؛ اگر عوض شد، به صادق بگو باید دوباره در داشبورد Cloudflare کپی و Deploy شود.

## ۳. مدل داده (همه «رکورد» با شناسهٔ یکتا)
محلی در `localStorage['mediceen_db']`: `{recs:{kind:{id:{data, updated_at, deleted}}}, outbox:{'kind|id':1}, seq}`.
تنظیمات مخصوص دستگاه در `localStorage['mediceen_cfg']` (آدرس Worker، کد خانواده، device، اعلان، فیلترها) — در پشتیبان نمی‌آید.

| kind | فیلدها |
|---|---|
| `person` | name, color |
| `med` | name, aliases[], form, strength, unit, cat (drug/vit/sup), use, doctor, reason, rxDate, note, low {mode: off/days/qty, value}, archived |
| `pack` | medId, qty0 (مقدار اولیه)، exp (ISO میلادی؛ برای «فقط ماه» آخرین روز ماه)، expMode (gm/gd/jm/jd)، note, addedAt |
| `sched` | medId, personId, dose (۰ = بدون کسر)، unit, times['HH:MM'], freq (daily/days/every), days[getDay], every, start, end, note, active |
| `ev` | type (dose/skip/adj), medId, packId, amount, personId, occ, grp, at, by |
| `settings` (id=`main`) | tz, expDays — مشترک بین دو گوشی |

**قانون مهم موجودی:** موجودی هیچ‌وقت مستقیم ذخیره نمی‌شود. باقی‌ماندهٔ بسته = `qty0 − Σ dose + Σ adj` (`calc()`). به همین دلیل دو مصرف همزمان از دو گوشی هر دو حساب می‌شوند. اصلاح دستی موجودی = یک رویداد `adj` با اختلاف. برگرداندن = حذف همهٔ رویدادهای یک `grp`.
کسر مصرف (`recordDose`): اول از بسته‌های منقضی‌نشده به ترتیب نزدیک‌ترین انقضا، بعد بسته‌های منقضی (با پیام هشدار)؛ اگر موجودی نرسید، رویداد با `packId:null` ثبت می‌شود.
`occ` = `schedId|YYYY-MM-DD|HH:MM` — کلید یکتای هر نوبت یادآوری؛ در اپ و Worker یکسان.

## ۴. همگام‌سازی
- `POST /sync {since, changes}` → Worker با last-write-wins روی `updated_at` ذخیره می‌کند و تغییرات بعد از `seq` را برمی‌گرداند.
- هر `put/del` در `outbox` می‌رود؛ بعد از پاسخ موفق فقط اگر `updated_at` عوض نشده باشد از outbox پاک می‌شود.
- همگام‌سازی: هنگام باز شدن، برگشت به اپ، ۱.۲ ثانیه بعد از هر تغییر و هر ۴۵ ثانیه.
- احراز هویت: هدر `X-Family-Code` = Secret `FAMILY_CODE` در Worker. CORS فقط برای `https://sadeghmajedi.github.io`.
- `isDueOn` و `dayNum` عیناً در `index.html` و `worker/worker.js` هستند — هر تغییر را در هر دو جا بده.
- رندرهای خودکار (sync، تایمر) از `softRender()` استفاده می‌کنند تا متنی که کاربر در حال تایپ است پاک نشود.

- مهلت درخواست‌ها (v1.0.1): `api()` بعد از `API_TIMEOUT_MS` (۲۰ ثانیه) با `AbortController` قطع می‌شود و خطای «اتصال به Worker برقرار نشد» می‌دهد، تا `syncing` با اینترنت مختل گیر نکند؛ تغییرها در outbox می‌مانند و ارسال دوباره بی‌خطر است (`>=` روی `updated_at` در Worker).

## ۴٫۱. اینترنت مختل (v1.0.1، درس PFM v1.38.2، ۱۴ دسامبر ۲۰۲۶)
قبلاً ناوبری در `sw.js` network-first بدون مهلت بود؛ با اینترنتِ وصل ولی بی‌جواب به `github.io` صفحه تا ابد سفید می‌ماند (در Chromium بازتولید شد). حالا حداکثر `NET_TIMEOUT_MS` (۴ ثانیه) منتظر شبکه می‌ماند و بعد `index.html` کش‌شده؛ شبکه در پس‌زمینه کش را به‌روز می‌کند. فونت محلی است و مشکلی نداشت. **هیچ منبع بیرونیِ نگه‌دارنده‌ی نمایش (CSS یا `<script>` بیرونی در `<head>`) بدون این الگو اضافه نکن**؛ با اینترنتِ وصل ولی بی‌جواب، اپ را سفید نگه می‌دارد.

## ۵. اعلان‌ها
- Worker هر دقیقه (Cron) نوبت‌های ۱۵ دقیقهٔ اخیر را که هنوز نه فرستاده شده (`sent`) و نه ثبت شده‌اند، Push می‌کند. رمزنگاری RFC 8291 (aes128gcm) و VAPID (RFC 8292) با WebCrypto؛ کلیدها خودکار در جدول `meta`.
- **هرگز Service Worker را unregister نکن** : اشتراک Push به همان ثبت وابسته است. `doUpdate` اول نسخهٔ تازه را می‌گیرد و بعد جایگزین می‌کند.
- v1.1.1: `checkPush()` هنگام شروع و بازگشت، نبود اشتراک را تشخیص می‌دهد (`pushLost`) تا «✓ فعال» نادرست نمایش داده نشود.
- iOS: اجازهٔ اعلان باید مستقیم در click کاربر خواسته شود؛ دکمهٔ «فعال‌سازی اعلان» عمداً `hapbtn` نیست.
- کلیک روی اعلان → `?occ=...` یا `postMessage({type:'occ'})` → پنجرهٔ تأیید مصرف.

## ۵٫۱. پیشنهاد «کاربرد» (v1.1.0)
- دکمهٔ «پیشنهاد از منبع» در فرم دارو → `POST /indication {names}` در Worker. فقط نام‌های لاتین (حداقل ۳ حرف) فرستاده می‌شوند.
- Worker در openFDA (`api.fda.gov/drug/label.json`) **هر فیلد را جدا** جستجو می‌کند: `openfda.generic_name`، بعد `brand_name`، بعد `substance_name`. ترکیب OR با `+` در یک پرس‌وجو در آزمایش ۱۷ دسامبر نتیجهٔ بی‌ربط داد. 404 یعنی «نتیجه‌ای نیست».
- متن از `indications_and_usage` (یا `purpose`)؛ برچسب‌های هومیوپاتی و کوتاه/بی‌محتوا رد می‌شوند. خلاصهٔ فارسی با Workers AI (binding `AI`؛ مدل‌ها در `AI_MODELS`، اولی که جواب داد). نتیجه ۳۰ روز در `ind_cache`.
- کلید اختیاری openFDA: Secret `FDA_API_KEY`.
- در اپ فقط «پیشنهاد» است: با منبع، متن انگلیسی اصلی، لینک DailyMed و هشدار «توصیهٔ پزشکی نیست»؛ تا کاربر «استفاده» را نزند در فیلد نمی‌نشیند. **این هشدار و متن «درباره اپلیکیشن» (مصوب صادق) را حذف یا کمرنگ نکن.**

## ۵٫۲. ظاهر v1.1.0
- نام سازنده در نوار ثابت `.credit` بالای `.nav` (نه ته صفحه‌ها).
- پایین کشیدن `#view` وقتی `scrollTop` صفر است → `syncNow()` (نشانگر `#ptr`، آستانه ۷۰px، `touchmove` با `passive:false`). اگر همگام‌سازی خودکار در جریان باشد، تا پایانش صبر می‌کند.

## ۶. ظاهر
- پالت Refreshing Aqua Tones: `#004E64` `#00A5CF` `#9FFFCB` `#25A18E` `#7AE582` + دو رنگ هشدار خارج از پالت (`--amber`, `--coral`).
- دکمه‌ها: سایهٔ زیرین برجسته، با فشار پایین می‌روند (`.btn`). دکمه‌های اصلی `hapbtn` هستند: `wireHaptics` آن‌ها را به `div[role=button]` تبدیل و یک سوییچ بومی نامرئی رویشان می‌گذارد (لرزش iOS). رویداد را با `onHap(el, fn)` بگیر، نه click مستقیم.
- برند «سین»: هدر حرف «س» (مسیر SVG از Reem Kufi)، splash کلمهٔ «سین» با افکت «باز شدن کپسول» (۲.۱ ثانیه، با `prefers-reduced-motion`)، فوتر «طراحی و توسعه توسط **سید صادق ماجدی**».
- تقویم: نمایش شمسی؛ تاریخ انقضا قابل ورود به میلادی یا شمسی و نمایش هر دو. اعداد فارسی (`fa()`); ورودی‌ها اعداد فارسی/عربی/لاتین را می‌پذیرند (`num()`).
- روی متن فارسی `letter-spacing` نگذار. داخل `calc()` دور `+`/`-` فاصله بگذار.

## ۷. روش کار
- تغییرات مستقیم روی `main`؛ PR فقط اگر خواسته شود.
- ویرایش موضعی با Edit، نه بازنویسی کل فایل. قبل از commit: `node --check` روی JS استخراج‌شده از index.html، `sw.js` و `worker/worker.js`.
- قبل از شروع هر آپدیت، توضیح فارسی تغییرات را برای تأیید صادق بفرست.
- با هر بالا رفتن نسخه، سه جای بخش ۲ را با هم عوض کن.

## به‌روزرسانی مطمئن‌تر (v1.1.1، ۲۴ دسامبر ۲۰۲۶) — بر توضیح‌های قدیمی‌تر این فایل مقدم است
- `activate` فقط کش‌های `mediceen-` را پاک می‌کند؛ دامنه‌ی `sadeghmajedi.github.io` با اپ‌های دیگر مشترک است. هرگز `caches.keys()` را بدون فیلتر پیشوند پاک نکن و `getRegistrations()`/`unregister()` صدا نزن (اعلان mediceen از کار می‌افتد).
- `install` فایل‌ها را با `cache:'reload'` می‌گیرد تا HTML کهنه از کش HTTP وارد کش نسخه‌ی جدید نشود.
- بررسی نسخه هنگام بازگشت به اپ، حداکثر هر ۱۰ دقیقه.
- `controllerchange`: بارگذاری خودکار فقط هنگام splash؛ بعد از آن `updReady` و دکمه، تا فرم نیمه‌کاره از دست نرود. اول باید تا `controller.state === 'activated'` صبر کرد (رویداد پیش از پاک شدن کش قبلی می‌آید)؛ اگر کش نسخه‌ی خود صفحه هست یعنی صفحه تازه است. پس الگوی نام کش را عوض نکن.
- رسیدن `index.html` در `install` اجباری است؛ وگرنه نصب ناموفق و نسخهٔ قبلی می‌ماند.
