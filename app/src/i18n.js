// UI strings (Persian default, English), number/date/size formatting.
const STR = {
  fa: {
    search: 'جستجو',
    searchPlaceholder: 'جستجو',
    searchHint: 'نام فایل یا پوشه را بنویسید',
    searching: 'در حال جستجو…',
    noResults: 'چیزی پیدا نشد',
    resultsCount: '{n} نتیجه',
    foldersScanned: '{n} پوشه بررسی شد',
    scopeFolder: 'همین پوشه',
    scopeSub: 'زیرپوشه‌ها',
    scopeAll: 'همهٔ پوشه‌ها',
    showInFolder: 'نمایش در پوشه',
    sortView: 'نما و مرتب‌سازی',
    gridView: 'نمای شبکه‌ای',
    listView: 'نمای فهرستی',
    ascending: 'صعودی',
    descending: 'نزولی',
    foldersFirst: 'اول پوشه‌ها',
    doneSelecting: 'پایان انتخاب',
    newFile: 'فایل خالی تازه',
    fileName: 'نام فایل',
    untitled: 'بی‌نام',
    goToFolder: 'رفتن به پوشه',
    speed: 'سرعت پخش',
    playlist: 'فهرست پخش',
    subSize: 'اندازهٔ زیرنویس',
    size_s: 'کوچک',
    size_m: 'متوسط',
    size_l: 'بزرگ',
    size_xl: 'خیلی بزرگ',
    subBg: 'پس‌زمینهٔ زیرنویس',
    subDelay: 'تأخیر زیرنویس',
    oneAudioTrack: 'این ویدیو فقط یک صدا دارد',
    repeat_off: 'تکرار: خاموش',
    repeat_all: 'تکرار همه',
    repeat_one: 'تکرار همین فایل',
    repeat_shuffle: 'پخش تصادفی',
    zoom: 'بزرگ‌نمایی',
    zoomFit: 'اندازهٔ صفحه',
    zoomFill: 'پر کردن صفحه',
    zoomActual: 'اندازهٔ واقعی (۱۰۰٪)',
    zoomIn: 'بزرگ‌تر',
    zoomOut: 'کوچک‌تر',
    slideshow: 'نمایش خودکار',
    slideshowStop: 'توقف نمایش خودکار',
    chZoom: 'بزرگ‌نمایی عکس با دکمهٔ کانال',
    thisNetwork: 'در این شبکه',
    scanNoneShort: 'دستگاهی پیدا نشد',
    scanningShort: 'در حال جستجو…',
    scanAgain: 'جستجوی دوباره',
    connectTo: 'اتصال به {name}',
    connect: 'اتصال',
    connectGuest: 'ورود مهمان',
    guest: 'مهمان',
    needHost: 'آدرس سرور را وارد کنید',
    saveAnyway: 'سرور در دسترس نیست. با این حال ذخیره شود؟',
    optional: 'اختیاری',
    appName: 'نت‌فایلز',
    appSub: 'مدیریت فایل‌های شبکه',
    servers: 'سرورها',
    addServer: 'افزودن سرور',
    findServers: 'جستجو در شبکه',
    transfers: 'انتقال‌ها',
    settings: 'تنظیمات',
    welcomeTitle: 'به نت‌فایلز خوش آمدید',
    welcomeText: 'یک سرور را از فهرست انتخاب کنید یا سرور تازه‌ای اضافه کنید. فایل‌ها مستقیم از شبکه باز و پخش می‌شوند و چیزی روی تلویزیون ذخیره نمی‌شود.',
    noServers: 'هنوز سروری اضافه نشده است.',
    loading: 'در حال بارگذاری…',
    empty: 'این پوشه خالی است',
    retry: 'تلاش دوباره',
    up: 'پوشهٔ بالاتر',
    select: 'انتخاب',
    newFolder: 'پوشهٔ تازه',
    paste: 'چسباندن',
    sort: 'مرتب‌سازی',
    refresh: 'تازه‌سازی',
    more: 'گزینه‌ها',
    open: 'باز کردن',
    play: 'پخش',
    playFromStart: 'پخش از ابتدا',
    rename: 'تغییر نام',
    copy: 'کپی',
    move: 'انتقال',
    del: 'حذف',
    info: 'مشخصات',
    edit: 'ویرایش',
    remove: 'حذف از فهرست',
    cancel: 'انصراف',
    save: 'ذخیره',
    ok: 'تأیید',
    yes: 'بله',
    no: 'خیر',
    close: 'بستن',
    test: 'آزمایش اتصال',
    testing: 'در حال اتصال…',
    connectedOk: 'اتصال برقرار شد',
    serverName: 'نام نمایشی',
    serverHost: 'آدرس سرور (IP یا نام)',
    serverPort: 'پورت',
    serverUser: 'نام کاربری',
    serverPass: 'رمز عبور',
    serverShare: 'پوشهٔ اشتراکی',
    guestHint: 'نام کاربری و رمز رایانه یا NAS را وارد کنید، یا «ورود مهمان» را بزنید.',
    addTitle: 'افزودن سرور SMB',
    editTitle: 'ویرایش سرور',
    scanning: 'در حال جستجوی سرورهای SMB در شبکه…',
    scanNone: 'سروری پیدا نشد. می‌توانید آدرس را دستی وارد کنید.',
    scanTitle: 'سرورهای پیداشده',
    selected: '{n} مورد انتخاب شده',
    clipCopy: '{n} مورد برای کپی آماده است — به پوشهٔ مقصد بروید و «چسباندن» را بزنید.',
    clipMove: '{n} مورد برای انتقال آماده است — به پوشهٔ مقصد بروید و «چسباندن» را بزنید.',
    clearClip: 'لغو',
    confirmDelete: '{n} مورد برای همیشه از روی سرور حذف شود؟',
    confirmDeleteOne: '«{name}» برای همیشه از روی سرور حذف شود؟',
    confirmRemoveServer: 'سرور «{name}» از فهرست حذف شود؟',
    folderName: 'نام پوشه',
    newName: 'نام تازه',
    done: 'انجام شد',
    deleted: 'حذف شد',
    jobQueued: 'انتقال شروع شد — پیشرفت در «انتقال‌ها»',
    noJobs: 'انتقالی در کار نیست.',
    jobCopy: 'کپی',
    jobMove: 'انتقال',
    jobRunning: 'در حال انجام',
    jobDone: 'تمام شد',
    jobError: 'خطا',
    jobCancelled: 'لغو شد',
    jobQueuedState: 'در صف',
    clearDone: 'پاک کردن تمام‌شده‌ها',
    cancelJob: 'لغو انتقال',
    files: 'فایل',
    sortName: 'نام',
    sortDate: 'تاریخ تغییر',
    sortSize: 'حجم',
    sortType: 'نوع',
    showHidden: 'نمایش فایل‌های پنهان',
    language: 'زبان',
    on: 'روشن',
    off: 'خاموش',
    path: 'مسیر',
    size: 'حجم',
    modified: 'تاریخ تغییر',
    type: 'نوع',
    folder: 'پوشه',
    share: 'پوشهٔ اشتراکی',
    resumeTitle: 'ادامهٔ پخش',
    resumeFrom: 'ادامه از {t}',
    startOver: 'از ابتدا',
    subtitles: 'زیرنویس',
    subOff: 'بدون زیرنویس',
    audioTrack: 'صدا',
    playbackError: 'پخش این فایل ممکن نشد. ممکن است قالب یا کدک آن توسط پخش‌کنندهٔ تلویزیون پشتیبانی نشود.',
    hintOk: 'باز کردن',
    hintBack: 'بازگشت',
    hintOptions: 'گزینه‌ها (نگه داشتن OK)',
    hintSelect: 'انتخاب',
    hintPlayer: [['OK', 'مکث / پخش'], ['◀ ▶', '۱۰ ثانیه عقب / جلو'], ['▲', 'زیرنویس'], ['BACK', 'خروج']],
    exitApp: 'از برنامه خارج می‌شوید؟',
    serviceError: 'سرویس برنامه اجرا نشد: {e}',
    errors: {
      EAUTH: 'نام کاربری یا رمز عبور اشتباه است',
      EACCES: 'دسترسی مجاز نیست',
      ENOENT: 'پیدا نشد',
      EEXIST: 'فایلی با همین نام وجود دارد',
      ENOTEMPTY: 'پوشه خالی نیست',
      ETIMEDOUT: 'سرور پاسخ نداد',
      ECONNREFUSED: 'سرور اتصال را نپذیرفت (پورت ۴۴۵ بسته است؟)',
      EHOSTUNREACH: 'سرور در دسترس نیست',
      ENETUNREACH: 'شبکه در دسترس نیست',
      ENOTFOUND: 'نام سرور پیدا نشد',
      EBUSY: 'فایل در حال استفاده است',
      ENOSPC: 'فضای سرور پر است',
      EXDEV: 'انتقال بین دو پوشهٔ اشتراکی متفاوت',
      EINVAL: 'درخواست نامعتبر',
      ECONNRESET: 'اتصال قطع شد',
      ENOCONN: 'سرور پیدا نشد',
    },
  },
  en: {
    search: 'Search',
    searchPlaceholder: 'Search',
    searchHint: 'Type a file or folder name',
    searching: 'Searching…',
    noResults: 'Nothing found',
    resultsCount: '{n} results',
    foldersScanned: '{n} folders searched',
    scopeFolder: 'This Folder',
    scopeSub: 'Sub Folders',
    scopeAll: 'All Folders',
    showInFolder: 'Show in folder',
    sortView: 'View & sort',
    gridView: 'Grid View',
    listView: 'List View',
    ascending: 'Ascending',
    descending: 'Descending',
    foldersFirst: 'Sort Folders First',
    doneSelecting: 'Done',
    newFile: 'New Blank File',
    fileName: 'File name',
    untitled: 'Untitled',
    goToFolder: 'Go to Folder',
    speed: 'Playback speed',
    playlist: 'Playlist',
    subSize: 'Subtitle size',
    size_s: 'Small',
    size_m: 'Medium',
    size_l: 'Large',
    size_xl: 'Extra large',
    subBg: 'Subtitle background',
    subDelay: 'Subtitle delay',
    oneAudioTrack: 'This video has only one audio track',
    repeat_off: 'Repeat off',
    repeat_all: 'Repeat all',
    repeat_one: 'Repeat one',
    repeat_shuffle: 'Shuffle',
    zoom: 'Zoom',
    zoomFit: 'Zoom to fit',
    zoomFill: 'Fill screen',
    zoomActual: 'Actual size (100%)',
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    slideshow: 'Slideshow',
    slideshowStop: 'Stop slideshow',
    chZoom: 'Zoom photos with CH +/−',
    thisNetwork: 'This network',
    scanNoneShort: 'No devices found',
    scanningShort: 'Searching…',
    scanAgain: 'Search again',
    connectTo: 'Connect to {name}',
    connect: 'Connect',
    connectGuest: 'Guest',
    guest: 'guest',
    needHost: 'Enter the server address',
    saveAnyway: 'The server is not reachable. Save anyway?',
    optional: 'optional',
    appName: 'Netfiles',
    appSub: 'Network file manager',
    servers: 'Servers',
    addServer: 'Add server',
    findServers: 'Find on network',
    transfers: 'Transfers',
    settings: 'Settings',
    welcomeTitle: 'Welcome to Netfiles',
    welcomeText: 'Pick a server from the list or add a new one. Files are opened and streamed straight from the network; nothing is stored on the TV.',
    noServers: 'No servers yet.',
    loading: 'Loading…',
    empty: 'This folder is empty',
    retry: 'Retry',
    up: 'Parent folder',
    select: 'Select',
    newFolder: 'New folder',
    paste: 'Paste',
    sort: 'Sort',
    refresh: 'Refresh',
    more: 'Options',
    open: 'Open',
    play: 'Play',
    playFromStart: 'Play from start',
    rename: 'Rename',
    copy: 'Copy',
    move: 'Move',
    del: 'Delete',
    info: 'Info',
    edit: 'Edit',
    remove: 'Remove from list',
    cancel: 'Cancel',
    save: 'Save',
    ok: 'OK',
    yes: 'Yes',
    no: 'No',
    close: 'Close',
    test: 'Test connection',
    testing: 'Connecting…',
    connectedOk: 'Connected',
    serverName: 'Display name',
    serverHost: 'Server address (IP or name)',
    serverPort: 'Port',
    serverUser: 'User name',
    serverPass: 'Password',
    serverShare: 'Share',
    guestHint: 'Enter the user name and password of the computer or NAS, or choose Guest.',
    addTitle: 'Add SMB server',
    editTitle: 'Edit server',
    scanning: 'Looking for SMB servers on the network…',
    scanNone: 'No servers found. You can enter the address by hand.',
    scanTitle: 'Servers found',
    selected: '{n} selected',
    clipCopy: '{n} item(s) ready to copy — open the destination folder and choose Paste.',
    clipMove: '{n} item(s) ready to move — open the destination folder and choose Paste.',
    clearClip: 'Cancel',
    confirmDelete: 'Delete {n} item(s) from the server for good?',
    confirmDeleteOne: 'Delete “{name}” from the server for good?',
    confirmRemoveServer: 'Remove “{name}” from the list?',
    folderName: 'Folder name',
    newName: 'New name',
    done: 'Done',
    deleted: 'Deleted',
    jobQueued: 'Transfer started — see Transfers',
    noJobs: 'No transfers.',
    jobCopy: 'Copy',
    jobMove: 'Move',
    jobRunning: 'Running',
    jobDone: 'Done',
    jobError: 'Error',
    jobCancelled: 'Cancelled',
    jobQueuedState: 'Queued',
    clearDone: 'Clear finished',
    cancelJob: 'Cancel transfer',
    files: 'files',
    sortName: 'Name',
    sortDate: 'Date modified',
    sortSize: 'Size',
    sortType: 'Type',
    showHidden: 'Show hidden files',
    language: 'Language',
    on: 'On',
    off: 'Off',
    path: 'Path',
    size: 'Size',
    modified: 'Modified',
    type: 'Type',
    folder: 'Folder',
    share: 'Share',
    resumeTitle: 'Resume playback',
    resumeFrom: 'Resume from {t}',
    startOver: 'Start over',
    subtitles: 'Subtitles',
    subOff: 'Off',
    audioTrack: 'Audio',
    playbackError: 'This file could not be played. Its format or codec may not be supported by the TV player.',
    hintOk: 'Open',
    hintBack: 'Back',
    hintOptions: 'Options (hold OK)',
    hintSelect: 'Select',
    hintPlayer: [['OK', 'pause / play'], ['◀ ▶', '10 s back / forward'], ['▲', 'subtitles'], ['BACK', 'exit']],
    exitApp: 'Exit the app?',
    serviceError: 'The app service did not start: {e}',
    errors: {
      EAUTH: 'Wrong user name or password',
      EACCES: 'Access denied',
      ENOENT: 'Not found',
      EEXIST: 'A file with that name already exists',
      ENOTEMPTY: 'Folder is not empty',
      ETIMEDOUT: 'The server did not answer',
      ECONNREFUSED: 'Connection refused (is port 445 closed?)',
      EHOSTUNREACH: 'Server unreachable',
      ENETUNREACH: 'Network unreachable',
      ENOTFOUND: 'Server name not found',
      EBUSY: 'File is in use',
      ENOSPC: 'Server disk is full',
      EXDEV: 'Cannot move between different shares',
      EINVAL: 'Invalid request',
      ECONNRESET: 'Connection lost',
      ENOCONN: 'Server not found',
    },
  },
};

let lang = 'en';
try { lang = localStorage.getItem('nf.lang') || 'en'; } catch (e) { /* storage unavailable */ }

export function getLang() { return lang; }
export function setLang(l) {
  lang = STR[l] ? l : 'en';
  try { localStorage.setItem('nf.lang', lang); } catch (e) { /* ignore */ }
  applyDocLang();
}
export function applyDocLang() {
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'fa' ? 'rtl' : 'ltr';
  const nodes = document.querySelectorAll('[data-t]');
  for (let i = 0; i < nodes.length; i++) nodes[i].textContent = t(nodes[i].getAttribute('data-t'));
}

export function t(key, vars) {
  let s = STR[lang][key];
  if (s === undefined) s = STR.en[key] !== undefined ? STR.en[key] : key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? num(vars[k]) : m));
  return s;
}

export function errText(e) {
  const code = e && (e.error || e.code);
  const map = STR[lang].errors;
  if (code && map[code]) return map[code];
  return (e && e.message) || String(e);
}

const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
export function num(v) {
  const s = String(v);
  return lang === 'fa' ? s.replace(/\d/g, (d) => FA_DIGITS[d]) : s;
}

export function fmtSize(n) {
  if (n === undefined || n === null) return '';
  const u = lang === 'fa' ? ['بایت', 'ک.ب', 'م.ب', 'گ.ب', 'ت.ب'] : ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  const v = i === 0 ? String(n) : n < 10 ? n.toFixed(1) : String(Math.round(n));
  return num(v) + ' ' + u[i];
}

function toJalali(gy, gm, gd) {
  const gdm = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  let jy = gy <= 1600 ? 0 : 979;
  gy -= gy <= 1600 ? 621 : 1600;
  const gy2 = gm > 2 ? gy + 1 : gy;
  let days = 365 * gy + Math.floor((gy2 + 3) / 4) - Math.floor((gy2 + 99) / 100) + Math.floor((gy2 + 399) / 400) - 80 + gd + gdm[gm - 1];
  jy += 33 * Math.floor(days / 12053);
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  const jm = days < 186 ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
  const jd = 1 + (days < 186 ? days % 31 : (days - 186) % 30);
  return [jy, jm, jd];
}

const pad = (n) => (n < 10 ? '0' : '') + n;
export function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (lang === 'fa') {
    const j = toJalali(d.getFullYear(), d.getMonth() + 1, d.getDate());
    return num(j[0] + '/' + pad(j[1]) + '/' + pad(j[2]) + '  ' + pad(d.getHours()) + ':' + pad(d.getMinutes()));
  }
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '  ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + pad(m) : m) + ':' + pad(s);
}

export const _test = { toJalali };
