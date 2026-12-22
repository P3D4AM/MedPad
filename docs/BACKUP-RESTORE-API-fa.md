# قرارداد API بکاپ و بازگردانی — v1.9.16-dev.11 (مأموریت بخش ۲)

> همهٔ مسیرها **فقط مدیر** (کوکی نشست پنل) هستند؛ هر پاسخ `ok` بولی دارد و خطاها فارسی و صادقانه‌اند. بکاپ‌ها در `<نصب>/backups` (یا مسیر مطلق پیکربندی‌شده) ذخیره می‌شوند. **هیچ‌گاه** در متن پاسخ/لاگ، رمز یا بایت کلید هلو نوشته نمی‌شود.

## ساختار فایل بکاپ

```
manifest.json              formatVersion=1 · kind=full|partial · app=medpad · appVersion
                           · schemaVersion · createdAt · datasets{key: rowCount}
data/<دسته>/<Model>.jsonl  یک ردیف JSON در هر خط (شناسه‌ها دست‌نخورده)
files/voice/<name>         فایل‌های صوتی ارجاع‌شده
files/images/<name>        تصاویر گالری
meta/holoo.key             همراه دستهٔ settings — همان کلیدی که رمزنگاری هلو می‌خواند
```

نسخهٔ رمزنگاری‌شده: پیشوند `MEDPADENC1` + salt + iv + تگ GCM + متن AES-256-GCM (کلید از scrypt با رمز مدیر).

## ۱) GET `/api/admin/backup/catalog`

فهرست دسته‌ها با شمار زندهٔ ردیف‌ها + وضعیت زمان‌بندی + مسیر ذخیره + فضای آزاد. `excludedByDesign` توضیح می‌دهد چرا وضعیت دستگاه/نشست (توکن‌ها، اعلان‌های در انتظار، اشتراک Push، ردیابی لحظه‌ای) عمداً بکاپ نمی‌شود.

۱۴ دسته: `customers` · `users` · `assignments` · `links` · `products` · `holoo-mirror` · `purchases` · `visits` · `notes` · `media` · `settings` · `holoo-sync` · `geo` · `audit-logs`.

## ۲) POST `/api/admin/backup/create`

```json
{ "datasets": ["customers", "notes"], "password": "…" }
```

- `datasets` حذف‌شده/خالی = **بکاپ کامل** (هر ۱۴ دسته)؛ زیرمجموعه = بکاپ انتخابی (`kind=partial`).
- `password` اختیاری (حداقل ۶ نویسه) → فایل `.enc` رمزنگاری‌شده.
- پاسخ: `{ ok, name, size, tookMs, kind, datasets{key:n}, encrypted }` — نام فایل `medpad-backup-YYYYMMDD-HHMMSS-mmm[.enc]` (دقت میلی‌ثانیه‌ای؛ برخورد نام ممکن نیست).

## ۳) GET `/api/admin/backup/list`

فهرست فایل‌های موجود + وضعیت سلامت هرکدام (باز شدن zip + manifest + CRC) + `schedule`.

## ۴) POST `/api/admin/backup/inspect`

بدون دست زدن به دیتابیس، فایل را اعتبارسنجی و شرح می‌دهد. **multipart** (`file` + `password`?) برای فایل تازه آپلود‌شده یا **JSON** `{ name, password? }` برای فایل موجود در فروشگاه. پاسخ: `{ ok, encrypted, manifest, datasets, rows, warnings }`. خطاهای فارسی: رمز لازم/غلط · manifest خراب · `این فایل بکاپ MedPad نیست` · ناسازگاری نسخهٔ قالب · نبود جدول‌ها در این نصب (بکاپ از نسخهٔ جدیدتر).

## ۵) POST `/api/admin/backup/restore`

**multipart**: `file` + `password`? + `datasets` (csv اختیاری) + `conflict` (`skip`|`overwrite`؛ پیش‌فرض `skip`) — یا **JSON** `{ name, password?, datasets?, conflict? }`.

ترتیب الزامی داخل کتابخانه: اعتبارسنجی → دروازهٔ وابستگی → دروازهٔ دیسک → **بکاپ اضطراری قبل از هر تغییری** → اعمال تراکنشی هر دسته (شکست یک دسته فقط خودش را می‌غلتاند و گزارش می‌شود) → فایل‌ها بعد از ردیف‌ها.

پاسخ: `{ ok, datasets{key:{inserted,skipped,replaced,error?}}, files:{copied,skipped}, safetyBackup, warnings }`.

سیاست‌ها: `skip` = ردیف موجود دست‌نخورده (ادغام)؛ `overwrite` = جایگزینی همان شناسه. **رکورد مقصدِ غایب در بکاپ هیچ‌وقت حذف نمی‌شود**؛ `Config` با کلید `adminSession` هرگز احیا نمی‌شود؛ اجرای مجدد همان بکاپ idempotent است.

## ۶) GET `/api/admin/backup/download/[name]` · DELETE `/api/admin/backup/file/[name]`

دانلود (بایت‌به‌بایت همان فایل) و حذف تک فایل — نام با regex اعتبارسنجی می‌شود (پیمایش مسیر ناممکن).

## ۷) POST `/api/admin/backup/ops`

```json
{ "op": "schedule", "enabled": true, "hour": 3, "retention": 14 }
{ "op": "tick" }
{ "op": "set-dir", "dir": "D:\\MedPadBackups" }
{ "op": "move-out", "name": "…", "destDir": "…" }
{ "op": "import-external", "path": "…", "password": "…" }
{ "op": "prune" }
```

`tick` همان بررسی زمان‌بند است (برای تست/مدیر)؛ `import-external` فایل بیرونی را اعتبارسنجی و در فروشگاه درج می‌کند (رمز اختیاری برای فایل‌های `.enc`).

## امنیت

- رمزها هرگز لاگ/ذخیره نمی‌شوند؛ ردیف حسابرسی برای create/restore/refused/delete/schedule ثبت می‌شود.
- مسیرها مطلق+بدون `..`؛ نام‌های zip با نگه‌دارندهٔ مسیر (path traversal) رد می‌شوند.
- بکاپ کامل شامل hash رمزهای کاربران است (bcrypt) — فایل بکاپ به اندازهٔ دیتابیس حساس است؛ رمزگذاری AES برای محافظت در جابه‌جایی توصیه می‌شود.
