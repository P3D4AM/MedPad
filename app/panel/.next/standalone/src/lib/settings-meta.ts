/**
 * phase 4 — settings metadata (PURE module: no db, no server imports).
 *
 * Shared by the SERVER (lib/settings.ts re-exports the category table) and
 * the CLIENT (SettingsTab renders from it) — so the unified «تنظیمات»
 * section's structure has exactly ONE definition and the panel can never
 * drift back into an ad-hoc dialog.
 *
 * Range/defaults here MUST mirror SETTING_DEFS in lib/settings.ts (the
 * server re-validates everything on write anyway — this copy only powers
 * labels, hints and input affordances).
 */

export interface SettingFieldMeta {
  key: string
  label: string
  desc: string
  kind: 'number' | 'toggle'
  min?: number
  max?: number
  unit?: string
}

export const SETTING_FIELDS: Record<string, SettingFieldMeta> = {
  appTokenTtlHours: {
    key: 'appTokenTtlHours',
    label: 'انقضای نشست اپ (ساعت)',
    desc: 'نشست‌های جدید اپ بعد از این مدت منقضی می‌شوند و کاربر باید دوباره وارد شود. ۰ = بدون انقضا. تغییر این مقدار روی نشست‌های فعلی اثر گذشته ندارد.',
    kind: 'number',
    min: 0,
    max: 8760,
  },
  gpsMaxAccuracyM: {
    key: 'gpsMaxAccuracyM',
    label: 'حداکثر خطای قابل‌قبول GPS (متر)',
    desc: 'اگر دقت گزارش‌شدهٔ دستگاه بدتر از این مقدار باشد، موقعیت «ثبت‌نشده» در نظر گرفته می‌شود (خود رویداد ثبت می‌ماند). ۰ = عدم فیلتر بر اساس دقت.',
    kind: 'number',
    min: 0,
    max: 500,
  },
  trackEnabled: {
    key: 'trackEnabled',
    label: 'ردیابی پس‌زمینه فعال باشد',
    desc: 'خاموش = دستگاه‌ها موقعیت نمی‌فرستند؛ داده‌های قبلی حفظ می‌شوند.',
    kind: 'toggle',
  },
  trackMoveIntervalSec: {
    key: 'trackMoveIntervalSec',
    label: 'فاصلهٔ ارسال در حرکت (ثانیه)',
    desc: 'هدفِ ارسال موقعیت وقتی مدرپ در حال حرکت است (پیشنهاد دستورالعمل: ۳۰ تا ۶۰ ثانیه).',
    kind: 'number',
    min: 15,
    max: 600,
    unit: 'ثانیه',
  },
  trackStillIntervalSec: {
    key: 'trackStillIntervalSec',
    label: 'فاصلهٔ ارسال در سکون (ثانیه)',
    desc: 'هدفِ ارسال موقعیت وقتی مدرپ ثابت است (پیشنهاد دستورالعمل: ۲ تا ۵ دقیقه).',
    kind: 'number',
    min: 60,
    max: 3600,
    unit: 'ثانیه',
  },
  trackMotionThresholdM: {
    key: 'trackMotionThresholdM',
    label: 'آستانهٔ تشخیص حرکت (متر)',
    desc: 'جابه‌جایی کمتر از این مقدار «سکون» حساب می‌شود.',
    kind: 'number',
    min: 5,
    max: 500,
    unit: 'متر',
  },
  trackMaxAgeSec: {
    key: 'trackMaxAgeSec',
    label: 'حداکثر عمر موقعیت تازه (ثانیه)',
    desc: 'موقعیت قدیمی‌تر از این هرگز به‌عنوان موقعیت زنده نمایش داده نمی‌شود.',
    kind: 'number',
    min: 60,
    max: 21600,
    unit: 'ثانیه',
  },
  trackRetentionDays: {
    key: 'trackRetentionDays',
    label: 'نگه‌داری مسیر موقعیت (روز)',
    desc: 'موقعیت‌های دریافتی قدیمی‌تر از این مدت در بوت پاک‌سازی می‌شوند (فقط داده‌های دریافتی — هرگز بی‌صدا و هرگز دادهٔ ارسال‌نشده).',
    kind: 'number',
    min: 7,
    max: 365,
    unit: 'روز',
  },
  eventRetentionDays: {
    key: 'eventRetentionDays',
    label: 'نگه‌داری گزارش رویدادها (روز)',
    desc: 'رویدادهای عملیاتی دستگاه‌ها قدیمی‌تر از این مدت پاک‌سازی می‌شوند. حسابرسی مدیر هرگز پاک نمی‌شود.',
    kind: 'number',
    min: 30,
    max: 730,
    unit: 'روز',
  },
  checkinGeoRequired: {
    key: 'checkinGeoRequired',
    label: 'الزام فاصلهٔ مکانی — چک‌این',
    desc: 'روشن = چک‌این خارج از شعاع مجاز رد می‌شود (خطای ۴۲۲). خاموش = ثبت می‌شود و «بدون کنترل فاصله» علامت می‌خورد.',
    kind: 'toggle',
  },
  checkinGeoRadiusM: {
    key: 'checkinGeoRadiusM',
    label: 'شعاع مجاز چک‌این (متر)',
    desc: '۰ = شعاع خودِ مشتری (پیش‌فرض ۱۵۰ متر). مستقل از چک‌اوت.',
    kind: 'number',
    min: 0,
    max: 5000,
    unit: 'متر',
  },
  checkoutGeoRequired: {
    key: 'checkoutGeoRequired',
    label: 'الزام فاصلهٔ مکانی — چک‌اوت',
    desc: 'مستقل از چک‌این. روشن = چک‌اوت خارج از شعاع رد می‌شود.',
    kind: 'toggle',
  },
  checkoutGeoRadiusM: {
    key: 'checkoutGeoRadiusM',
    label: 'شعاع مجاز چک‌اوت (متر)',
    desc: '۰ = شعاع خودِ مشتری. مستقل از چک‌این.',
    kind: 'number',
    min: 0,
    max: 5000,
    unit: 'متر',
  },
  pushEnabled: {
    key: 'pushEnabled',
    label: 'ارسال اعلان Push مرورگر',
    desc: 'خاموش = هیچ Pushی ارسال نمی‌شود؛ مرکز اعلان درون پنل همچنان کامل کار می‌کند.',
    kind: 'toggle',
  },
}

export interface SettingsCategory {
  key: string
  title: string
  hint: string
  /** numeric/string setting keys rendered as editable inputs ('defaultCity'
   *  is the string-valued city picker) */
  keys: string[]
  /** category carries info + links only (no editable server knob) */
  readOnly: boolean
}

/** The ELEVEN pre-defined categories of the comprehensive instruction. */
export const SETTINGS_CATEGORIES: SettingsCategory[] = [
  {
    key: 'general',
    title: 'عمومی',
    hint: 'اطلاعات نسخه و حالت اتصال. سرور مرجع نهایی همهٔ تنظیمات است؛ اپ تنظیمات مجاز را از سرور می‌گیرد.',
    keys: [],
    readOnly: true,
  },
  {
    key: 'application',
    title: 'اپلیکیشن',
    hint: 'تنظیمات اپ اندروید — در اولین فرصت دریافت و اعمال می‌شود؛ آفلاین، آخرین تنظیم معتبر حفظ می‌شود.',
    keys: ['defaultCity'],
    readOnly: false,
  },
  {
    key: 'tracking',
    title: 'موقعیت‌یابی و ردیابی',
    hint: 'سیاست ردیابی پس‌زمینه. مقادیر «هدف» هستند — اندروید ممکن است برای باتری فاصله‌ها را کش بدهد؛ پنل زمان واقعی دریافت را نشان می‌دهد.',
    keys: ['trackEnabled', 'trackMoveIntervalSec', 'trackStillIntervalSec', 'trackMotionThresholdM', 'trackMaxAgeSec', 'gpsMaxAccuracyM'],
    readOnly: false,
  },
  {
    key: 'notifications',
    title: 'اعلان‌ها',
    hint: 'اعلان سیستمی مرورگر برای مدیر — با اجازهٔ صریح شما و از طریق Service Worker؛ با بسته‌بودن مرورگر هم می‌رسد. مرکز اعلان درون پنل همیشه بدون مجوز هم کار می‌کند.',
    keys: ['pushEnabled'],
    readOnly: false,
  },
  {
    key: 'customers-geo',
    title: 'مشتریان و جغرافیا',
    hint: 'سیاست جلوگیری از ثبت مشتری تکراری — سرور با املای متفاوت هم رکورد جدید نمی‌سازد مگر با تأیید صریح (force).',
    keys: [],
    readOnly: true,
  },
  {
    key: 'visit-plan',
    title: 'برنامهٔ بازدید',
    hint: 'کنترل فاصلهٔ مکانی چک‌این/چک‌اوت — دو سیاست کاملاً مستقل. ۰ متر = شعاع خودِ مشتری (پیش‌فرض ۱۵۰).',
    keys: ['checkinGeoRequired', 'checkinGeoRadiusM', 'checkoutGeoRequired', 'checkoutGeoRadiusM'],
    readOnly: false,
  },
  {
    key: 'assignment',
    title: 'تخصیص مشتری',
    hint: 'تخصیص فقط با تأیید مدیر انجام می‌شود؛ مدرپ می‌تواند درخواست تخصیص بفرستد و در اپ پیگیری کند.',
    keys: [],
    readOnly: true,
  },
  {
    key: 'sync',
    title: 'همگام‌سازی و اتصال',
    hint: 'نشست اپ و مشخصات همگام‌سازی. صف آفلاین اپ بدون هیچ چیزی از دست نمی‌رود و ارسال مجدد ضدتکرار است.',
    keys: ['appTokenTtlHours'],
    readOnly: false,
  },
  {
    key: 'diagnostics',
    title: 'عیب‌یابی و گزارش فنی',
    hint: 'گزارش رویدادهای عملیاتی دستگاه‌ها (مجوزها، سرویس، باتری، صف‌ها) و سلامت سرور.',
    keys: [],
    readOnly: true,
  },
  {
    key: 'security',
    title: 'امنیت و دسترسی',
    hint: 'کنترل‌های دسترسی و سیاست‌های امنیتی سمت سرور — توکن‌ها، رمزها و حسابرسی.',
    keys: [],
    readOnly: true,
  },
  {
    key: 'retention',
    title: 'نگه‌داری داده',
    hint: 'مدت نگه‌داری داده‌های عملیاتی. پاک‌سازی فقط روی داده‌های دریافتی انجام می‌شود و سیاستش در همین صفحه ثبت است.',
    keys: ['trackRetentionDays', 'eventRetentionDays'],
    readOnly: false,
  },
]
