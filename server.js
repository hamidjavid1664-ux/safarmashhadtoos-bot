require("dotenv").config();
const express = require("express");
const path = require("path");
const { Pool } = require("pg");
const CONFIG = require("./config");
const PRICING = require("./pricing");
const Campaign = require("./campaign-dey-1405");
const FoodModule = require("./food-module");

const app = express();

app.use(express.json({ limit: "20mb" }));
// تصویر کارت واریز مامان حسنا برای نمایش در فاکتورهای ربات
app.use("/food-assets", express.static(path.join(__dirname, "public", "food-assets")));
app.use("/business-assets", express.static(path.join(__dirname, "public", "business-assets")));
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || "https://safarmashhadtoos-bot.onrender.com").replace(/\/+$/, "");
const BUSINESS_POSTERS = {
  travel: `${PUBLIC_BASE_URL}/business-assets/safar-mashhad-toos.jpg`,
  food: `${PUBLIC_BASE_URL}/business-assets/maman-hosna-food.jpg`
};

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// قفل سراسریِ هر گفتگو در PostgreSQL؛ برخلاف صف حافظه‌ای، بین
// چند نمونه/سرویس Render که به یک دیتابیس وصل‌اند نیز مشترک است.
async function serializeChatUpdate(chatId, task) {
  const key = String(chatId || "");
  if (!key) return task();

  const client = await pool.connect();
  let locked = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
    locked = true;
    return await task();
  } finally {
    if (locked) {
      try {
        await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
      } catch (unlockError) {
        console.error("Could not release chat update lock:", unlockError.message);
      }
    }
    client.release();
  }
}

/*
 * =========================================================
 * نام انواع خدمات
 * =========================================================
 */

const TOUR_NAMES = {
  AIR: "✈️ تور هوایی",
  RAIL: "🚆 تور ریلی",
  BUS: "🚌 تور اتوبوسی",
  CARAVAN_BUS: "🚍 کاروان اتوبوسی",
  CARAVAN_RAIL: "🚆 کاروان ریلی",
  HOTEL: "🏨 فقط هتل"
};

const NEED_PASSENGER_LIST = [
  "AIR",
  "RAIL",
  "BUS",
  "CARAVAN_BUS",
  "CARAVAN_RAIL"
];

/*
 * =========================================================
 * ابزارهای عمومی
 * =========================================================
 */

function isAdmin(chatId) {
  return String(chatId) === String(CONFIG.ADMIN_CHAT_ID);
}

// وضعیت فعال/غیرفعال بودن درخواست‌های جدید وام طرح نارون
let narvanEnabledCache = true;
let diamondEnabledCache = false;
let narvanOverLimitEnabledCache = false;
let trainChildTicketPercentCache = 65;

async function setDiamondEnabled(enabled) {
  diamondEnabledCache = Boolean(enabled);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS narvan_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(
    `INSERT INTO narvan_settings (setting_key, setting_value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    ["diamond_loan_enabled", enabled ? "true" : "false"]
  );
}

async function setNarvanEnabled(enabled) {
  narvanEnabledCache = Boolean(enabled);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS narvan_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(
    `INSERT INTO narvan_settings (setting_key, setting_value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    ["narvan_loan_enabled", enabled ? "true" : "false"]
  );
}

async function setNarvanOverLimitEnabled(enabled) {
  narvanOverLimitEnabledCache = Boolean(enabled);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS narvan_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(
    `INSERT INTO narvan_settings (setting_key, setting_value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    ["narvan_over_100m_enabled", enabled ? "true" : "false"]
  );
}

function en(v) {
  return String(v ?? "")
    .replace(/[۰-۹]/g, d =>
      String("۰۱۲۳۴۵۶۷۸۹".indexOf(d))
    )
    .replace(/[٠-٩]/g, d =>
      String("٠١٢٣٤٥٦٧٨٩".indexOf(d))
    );
}

function fa(v) {
  return String(v ?? "")
    .replace(/0/g, "۰")
    .replace(/1/g, "۱")
    .replace(/2/g, "۲")
    .replace(/3/g, "۳")
    .replace(/4/g, "۴")
    .replace(/5/g, "۵")
    .replace(/6/g, "۶")
    .replace(/7/g, "۷")
    .replace(/8/g, "۸")
    .replace(/9/g, "۹");
}

function money(v) {
  return Number(v || 0).toLocaleString("fa-IR");
}

function getChatId(m) {
  return String(
    m?.chat?.id ??
    m?.sender?.id ??
    m?.from?.id ??
    ""
  );
}

function getUsername(m) {
  return (
    m?.sender?.username ||
    m?.from?.username ||
    ""
  );
}

function getFirstName(m) {
  return (
    m?.sender?.first_name ||
    m?.sender?.firstName ||
    m?.from?.first_name ||
    m?.from?.firstName ||
    "کاربر"
  );
}

function normalizePhone(v) {
  let phone = en(v).replace(/[\s()\-]/g, "");
  if (phone.startsWith("+98")) phone = "0" + phone.slice(3);
  else if (phone.startsWith("0098")) phone = "0" + phone.slice(4);
  else if (phone.startsWith("98") && phone.length === 12) phone = "0" + phone.slice(2);
  return phone;
}

function validPhone(v) {
  return /^09\d{9}$/.test(normalizePhone(v));
}

function validNational(v) {
  return /^\d{10}$/.test(
    en(v).replace(/\D/g, "")
  );
}

function normalizeDate(v) {
  const p = en(v)
    .trim()
    .replace(/[.-]/g, "/")
    .split("/");

  if (p.length !== 3) return null;

  const y = Number(p[0]);
  const m = Number(p[1]);
  const d = Number(p[2]);

  if (
    !Number.isInteger(y) ||
    !Number.isInteger(m) ||
    !Number.isInteger(d) ||
    y < 1300 ||
    y > 1500 ||
    m < 1 ||
    m > 12 ||
    d < 1 ||
    d > (m <= 6 ? 31 : m <= 11 ? 30 : 29)
  ) {
    return null;
  }

  return `${y}/${String(m).padStart(2, "0")}/${String(d).padStart(2, "0")}`;
}

function jalaliToDay(v) {
  if (typeof v !== "string" || !/^\d{1,4}\/\d{1,2}\/\d{1,2}$/.test(v)) {
    throw new TypeError("تاریخ شمسی نامعتبر است؛ انتظار yyyy/mm/dd می‌رفت.");
  }
  const [jy, jm, jd] = v.split("/").map(Number);
  if (!Number.isInteger(jy) || !Number.isInteger(jm) || !Number.isInteger(jd) ||
      jm < 1 || jm > 12 || jd < 1 || jd > 31) {
    throw new TypeError("تاریخ شمسی خارج از محدوده است.");
  }

  let days =
    -355668 +
    365 * (jy - 1) +
    Math.floor((jy - 1) / 33) * 8 +
    Math.floor(((jy - 1) % 33 + 3) / 4) +
    jd -
    1;

  const md = [
    31, 31, 31, 31, 31, 31,
    30, 30, 30, 30, 30, 29
  ];

  for (let i = 0; i < jm - 1; i++) {
    days += md[i];
  }

  return days;
}

function todayJalali() {
  // تاریخ روز بر اساس ساعت ایران و تقویم شمسی؛ خروجی همیشه yyyy/mm/dd است.
  const parts = new Intl.DateTimeFormat("en-u-ca-persian-nu-latn", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Tehran"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const year = Number(values.year);
  const month = Number(values.month);
  const day = Number(values.day);

  if (!year || !month || !day || month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error("تبدیل تاریخ امروز به شمسی ناموفق بود.");
  }

  return `${year}/${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}`;
}


function validateTravelDate(value) {
  const normalized = normalizeDate(value);
  if (!normalized) return { ok: false, reason: "format" };
  const today = todayJalali();
  const year = Number(normalized.split("/")[0]);
  const currentYear = Number(today.split("/")[0]);
  if (year !== currentYear) return { ok: false, reason: "year", normalized };
  if (jalaliToDay(normalized) < jalaliToDay(today)) return { ok: false, reason: "past", normalized };
  return { ok: true, normalized };
}

function validTravelDatePair(departureDate, returnDate) {
  const a = validateTravelDate(departureDate);
  const b = validateTravelDate(returnDate);
  return a.ok && b.ok && jalaliToDay(b.normalized) > jalaliToDay(a.normalized);
}
/*
 * =========================================================
 * دیتابیس
 * =========================================================
 */

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS narvan_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(
    `INSERT INTO narvan_settings (setting_key, setting_value, updated_at)
     VALUES ($1, $2, NOW()) ON CONFLICT (setting_key) DO NOTHING`,
    ["narvan_loan_enabled", "true"]
  );
  const narvanSetting = await pool.query(
    "SELECT setting_value FROM narvan_settings WHERE setting_key=$1",
    ["narvan_loan_enabled"]
  );
  narvanEnabledCache = narvanSetting.rows[0]?.setting_value !== "false";
  await pool.query(`INSERT INTO narvan_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (setting_key) DO NOTHING`, ["diamond_loan_enabled", "false"]);
  const diamondSetting = await pool.query("SELECT setting_value FROM narvan_settings WHERE setting_key=$1", ["diamond_loan_enabled"]);
  diamondEnabledCache = diamondSetting.rows[0]?.setting_value === "true";
  await pool.query(`INSERT INTO narvan_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (setting_key) DO NOTHING`, ["narvan_over_100m_enabled", "false"]);
  const overLimitSetting = await pool.query("SELECT setting_value FROM narvan_settings WHERE setting_key=$1", ["narvan_over_100m_enabled"]);
  narvanOverLimitEnabledCache = overLimitSetting.rows[0]?.setting_value === "true";
  await pool.query(`INSERT INTO narvan_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (setting_key) DO NOTHING`, ["train_child_ticket_percent", "65"]);
  const trainPercentSetting = await pool.query("SELECT setting_value FROM narvan_settings WHERE setting_key=$1", ["train_child_ticket_percent"]);
  const parsedTrainPercent = Number(trainPercentSetting.rows[0]?.setting_value);
  trainChildTicketPercentCache = Number.isFinite(parsedTrainPercent) && parsedTrainPercent >= 1 && parsedTrainPercent <= 100 ? parsedTrainPercent : 65;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions(
      user_id TEXT PRIMARY KEY,
      state TEXT,
      data JSONB DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // جلوگیری از پردازش دوباره یک آپدیت بله؛ پردازش تکراری می‌تواند
  // یک پاسخ را هم‌زمان به‌عنوان پاسخ مرحله بعد بخواند و فرم مدیر را خراب کند.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS processed_webhook_updates(
      update_key TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // اطلاعات تماس مشتری فقط با رضایت صریح خودش ذخیره می‌شود؛ کد ملی هرگز در این جدول ثبت نمی‌شود.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_profiles(
      user_id TEXT PRIMARY KEY,
      applicant_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      consent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS requests(
      id SERIAL PRIMARY KEY,
      request_code TEXT UNIQUE,
      user_id TEXT,
      chat_id TEXT,
      username TEXT,
      applicant_name TEXT,
      phone TEXT,
      bale_id TEXT,
      request_type TEXT,
      payment_type TEXT,
      payload JSONB DEFAULT '{}'::jsonb,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  const cols = [
    "applicant_name",
    "phone",
    "bale_id",
    "payment_type",
    "payload",
    "status",
    "updated_at",
    "username",
    "request_type"
  ];

  for (const c of cols) {
    const type =
      c === "payload"
        ? "JSONB DEFAULT '{}'::jsonb"
        : c === "status"
        ? "TEXT DEFAULT 'pending'"
        : "TEXT";

    await pool.query(
      `ALTER TABLE requests ADD COLUMN IF NOT EXISTS ${c} ${type}`
    );
  }
}

async function getSession(id) {
  const r = await pool.query(
    "SELECT * FROM sessions WHERE user_id=$1",
    [String(id)]
  );

  return r.rows[0] || null;
}

async function saveSession(
  id,
  state,
  data = {}
) {
  await pool.query(
    `INSERT INTO sessions(
      user_id,
      state,
      data,
      updated_at
    )
    VALUES($1,$2,$3,NOW())
    ON CONFLICT(user_id)
    DO UPDATE SET
      state=EXCLUDED.state,
      data=EXCLUDED.data,
      updated_at=NOW()`,
    [
      String(id),
      state,
      JSON.stringify(data)
    ]
  );
}

async function clearSession(id) {
  await pool.query(
    "DELETE FROM sessions WHERE user_id=$1",
    [String(id)]
  );
}

async function getCustomerProfile(userId) {
  const result = await pool.query(
    "SELECT applicant_name, phone FROM customer_profiles WHERE user_id=$1",
    [String(userId)]
  );
  return result.rows[0] || null;
}

async function saveCustomerProfile(userId, applicantName, phone) {
  const normalizedPhone = normalizePhone(phone);
  if (!applicantName || !validPhone(normalizedPhone)) return;
  await pool.query(
    `INSERT INTO customer_profiles(user_id, applicant_name, phone, consent_at, updated_at)
     VALUES($1,$2,$3,NOW(),NOW())
     ON CONFLICT(user_id) DO UPDATE SET
       applicant_name=EXCLUDED.applicant_name,
       phone=EXCLUDED.phone,
       consent_at=NOW(),
       updated_at=NOW()`,
    [String(userId), String(applicantName).trim(), normalizedPhone]
  );
}

async function continueAfterTourPhone(chatId, data) {
  if (data.paymentType === "loan") {
    await askNational(chatId, data);
  } else {
    await showConfirm(chatId, data);
  }
}

async function askProfileConsent(chatId, data) {
  await saveSession(chatId, "TOUR_PROFILE_CONSENT", data);
  await sendMessage(
    chatId,
    "🔐 آیا اجازه می‌دهید نام و شماره تماس شما برای رزروهای بعدی ذخیره شود تا مجبور نباشید دوباره وارد کنید؟\n\nکد ملی شما ذخیره نمی‌شود.",
    {
      inline_keyboard: [
        [{ text: "✅ بله، ذخیره شود", callback_data: "TOUR_PROFILE_SAVE_YES" }],
        [{ text: "❌ خیر، ذخیره نشود", callback_data: "TOUR_PROFILE_SAVE_NO" }]
      ]
    }
  );
}

async function askTourProfileChoice(chatId, data, profile) {
  await saveSession(chatId, "TOUR_PROFILE_CHOICE", { ...data, savedProfile: profile });
  await sendMessage(
    chatId,
    `👤 اطلاعات تماس قبلی شما پیدا شد:\nنام: ${profile.applicant_name}\nشماره: ${profile.phone}\n\nاز اطلاعات قبلی استفاده می‌کنید؟`,
    {
      inline_keyboard: [
        [{ text: "✅ استفاده از اطلاعات قبلی", callback_data: "TOUR_PROFILE_USE" }],
        [{ text: "✏️ وارد کردن اطلاعات جدید", callback_data: "TOUR_PROFILE_NEW" }]
      ]
    }
  );
}

/*
 * =========================================================
 * ارتباط با بله
 * =========================================================
 */

async function bale(method, body) {
  if (!CONFIG.BOT_TOKEN) {
    throw new Error(
      "BALE_BOT_TOKEN / BOT_TOKEN تنظیم نشده است."
    );
  }

  const r = await fetch(
    `${CONFIG.BALE_API_BASE}${CONFIG.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    }
  );

  const j =
    await r.json().catch(() => ({}));

  if (!r.ok || j.ok === false) {
    throw new Error(
      j.description ||
      `Bale ${r.status}`
    );
  }

  return j;
}

async function sendMessage(
  chatId,
  text,
  reply_markup
) {
  const b = {
    chat_id: String(chatId),
    text
  };

  if (reply_markup) {
    b.reply_markup = reply_markup;
  }

  return bale("sendMessage", b);
}

async function editMessageText(chatId, messageId, text, reply_markup) {
  const body = { chat_id: String(chatId), message_id: Number(messageId), text };
  if (reply_markup) body.reply_markup = reply_markup;
  return bale("editMessageText", body);
}

async function sendPhoto(
  chatId,
  photo,
  caption,
  reply_markup
) {
  const body = {
    chat_id: String(chatId),
    photo,
    caption
  };
  if (reply_markup) body.reply_markup = reply_markup;
  return bale("sendPhoto", body);
}

async function sendDocument(
  chatId,
  document,
  caption
) {
  return bale("sendDocument", {
    chat_id: String(chatId),
    document,
    caption
  });
}

async function sendVoice(
  chatId,
  voice,
  caption
) {
  return bale("sendVoice", {
    chat_id: String(chatId),
    voice,
    caption
  });
}

async function answerCallback(id) {
  try {
    await bale(
      "answerCallbackQuery",
      {
        callback_query_id: id
      }
    );
  } catch (e) {
    console.log(
      "callback:",
      e.message
    );
  }
}

/*
 * =========================================================
 * منوی اصلی
 * =========================================================
 */

function mainKeyboard() {
  return {
    keyboard: [
      [
        {
          text: "🏨 رزرو هتل"
        },
        {
          text: "🚌 تورهای مشهد"
        }
      ],
      [
        {
          text: "🌟 کمپین آف دی‌ماه"
        }
      ],
      [
        {
          text: "🧳 خدمات گردشگری"
        }
      ],
      [
        {
          text: "📞 تماس با ما"
        },
        {
          text: "📢 کانال"
        }
      ],
      [
        {
          text: "📋 پیگیری درخواست"
        },
        {
          text: "⭐ ثبت بازخورد"
        }
      ],
      [
        {
          text: "🍲 غذای خانگی مامان حسنا"
        },
        {
          text: "🏠 انتخاب کسب‌وکار"
        }
      ]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

/*
 * =========================================================
 * منوی تورها
 * =========================================================
 */

function tourMenu() {
  return {
    inline_keyboard: [
      [
        {
          text: "✈️ تور هوایی",
          callback_data: "TOUR_AIR"
        }
      ],
      [
        {
          text: "🚆 تور ریلی",
          callback_data: "TOUR_RAIL"
        }
      ],
      [
        {
          text: "🚌 تور اتوبوسی",
          callback_data: "TOUR_BUS"
        }
      ],
      [
        {
          text: "🏨 فقط هتل",
          callback_data: "TOUR_HOTEL"
        }
      ],
      [
        {
          text: "🔙 بازگشت",
          callback_data: "BACK_MAIN"
        }
      ]
    ]
  };
}

function backKeyboard() {
  return {
    inline_keyboard: [
      [
        {
          text: "🔙 بازگشت",
          callback_data: "TOUR_BACK"
        },
        {
          text: "❌ لغو",
          callback_data: "TOUR_CANCEL"
        }
      ]
    ]
  };
}

/*
 * =========================================================
 * طرح نارون - طرح فعال مشتریان
 * =========================================================
 */

function narvanPlanText() {
  if (!narvanEnabledCache) {
    return `🌳 طرح نارون شهر بهشت

⏸️ طرح وام نارون فعلاً غیرفعال است.

🙏 ان‌شاءالله در آینده‌ای نه‌چندان دور، پس از فراهم شدن شرایط تأمین وام، امکان استفاده دوباره از طرح فراهم خواهد شد.

💵 در حال حاضر، سفرهای مشهد فقط به‌صورت نقدی قابل محاسبه و ثبت هستند.

📲 برای مشاهده تورها و محاسبه هزینه سفر نقدی، از گزینه زیر استفاده کنید.
☎️ پشتیبانی: ${CONFIG.CONTACT.phone}

💚 شهر بهشت؛ سفر هوشمندانه به مشهد مقدس`;
  }

  return `🌳 طرح نارون شهر بهشت

🌹 طرح نارون برای کمک به خانواده‌هایی در نظر گرفته شده است که قصد سفر زیارتی به مشهد مقدس دارند.

💠 شرایط دریافت وام طرح نارون:
🔹 هزینه کل تور تا ۵۰ میلیون تومان: ۲۰ میلیون تومان وام
🔹 هزینه کل تور بیشتر از ۵۰ تا ۷۰ میلیون تومان: ۳۰ میلیون تومان وام
🔹 هزینه کل تور بیشتر از ۷۰ تا ۱۰۰ میلیون تومان: ۴۰ میلیون تومان وام
🔹 هزینه کل تور بیشتر از ۱۰۰ میلیون تومان: مشمول شرایط فعلی طرح نیست

📅 مدت بازپرداخت: ۱۸ ماه
📊 سود: ۴٪ از کل مبلغ وام برای کل دوره بازپرداخت

📌 مبلغ وام بر اساس هزینه کل تور خانواده تعیین می‌شود. شرایط نهایی و مراحل دریافت وام پیش از ثبت درخواست به اطلاع متقاضی خواهد رسید.

📲 برای مشاهده تورها و محاسبه هزینه سفر، از گزینه زیر استفاده کنید.
☎️ پشتیبانی: ${CONFIG.CONTACT.phone}

💚 شهر بهشت؛ سفر هوشمندانه به مشهد مقدس`;
}

/*
 * =========================================================
 * طرح الماس (اطلاعات و تنظیمات مدیریتی قدیمی حفظ شده)
 * =========================================================
 */

function diamondPlanText() {
  if (!diamondEnabledCache) {
    return `💎 طرح الماس شهر بهشت

⏸️ طرح وام الماس فعلاً غیرفعال است.

🙏 ان‌شاءالله در آینده‌ای نه‌چندان دور، پس از فراهم شدن شرایط تأمین وام، امکان استفاده دوباره از طرح فراهم خواهد شد.

💵 در حال حاضر، سفرهای مشهد فقط به‌صورت نقدی قابل محاسبه و ثبت هستند.

☎️ پشتیبانی: ${CONFIG.CONTACT.phone}

💚 شهر بهشت؛ سفر هوشمندانه به مشهد مقدس`;
  }

  return `💎 طرح الماس شهر بهشت؛ زیارت، با برنامه‌ریزی هوشمندانه

🌹 در طرح الماس، متناسب با گزینه انتخابی، بخشی از هزینه سفر توسط متقاضی و بخش دیگر در قالب وام تأمین می‌شود.

💠 گزینه‌های سهم هزینه سفر:
🔹 ۸۰٪ وام، ۲۰٪ پرداخت نقدی متقاضی
🔹 ۶۰٪ وام، ۴۰٪ پرداخت نقدی متقاضی
🔹 ۷۰٪ وام، ۳۰٪ پرداخت نقدی متقاضی
🔹 ۵۰٪ وام، ۵۰٪ پرداخت نقدی متقاضی

📅 بازپرداخت: ۱۲ ماهه
📊 سود: ۳٪

📌 گزینه قابل استفاده و مبلغ نهایی، هنگام محاسبه و با توجه به شرایط طرح مشخص می‌شود.

📲 مراحل اقدام برای وام:
۱️⃣ نصب کیوبانک مهر
۲️⃣ تکمیل احراز هویت
۳️⃣ انجام اعتبارسنجی
۴️⃣ دریافت رتبه اعتباری

🟢 رتبه A و B: بدون ضامن؛ خودت ضامن حسابت هستی.
🟡 رتبه C و D و پایین‌تر: یک ضامن، نامه کسر از حقوق و فیش حقوقی لازم است.
🚫 بدون مراجعه به شعبه
📄 اصل مدارک باید بارگذاری شود.

📲 برای مشاهده تورها و محاسبه هزینه سفر، از منوی همین ربات اقدام کنید.
☎️ پشتیبانی: ${CONFIG.CONTACT.phone}

💚 شهر بهشت؛ سفر هوشمندانه به مشهد مقدس`;
}

function sendDiamondPlan(chatId) {
  const keyboard = [];
  // کلیدهای نصب کیوبانک فقط وقتی طرح الماس فعال است نمایش داده شوند.
  if (diamondEnabledCache) {
    keyboard.push([
      { text: "📲 نصب کیوبانک مهر", url: "https://qbank24.ir/downloads" }
    ]);
    keyboard.push([
      { text: "🤖 دانلود کیوبانک برای اندروید", url: "https://mehr-apps.hot.ir-central1.arvanstorage.ir/Qbank_8.0.5.apk?versionId=" }
    ]);
  } else {
    keyboard.push([{ text: "🚌 مشاهده تورها", callback_data: "NARVAN_TOURS" }]);
    keyboard.push([{ text: "💵 مشاهده تور و پرداخت نقدی", callback_data: "NARVAN_TOURS" }]);
  }
  keyboard.push([
    { text: "🔙 بازگشت", callback_data: "DIAMOND_BACK" }
  ]);
  return sendMessage(chatId, diamondPlanText(), { inline_keyboard: keyboard });
}

/*
 * =========================================================
 * اطلاعات پرداخت
 * =========================================================
 */

function paymentInfoText() {
  return `💵 اطلاعات پرداخت

🏦 بانک: ${CONFIG.PAYMENT.bank}
👤 به نام: ${CONFIG.PAYMENT.owner}

💳 شماره کارت:
${CONFIG.PAYMENT.card}

🏦 شماره حساب:
${CONFIG.PAYMENT.account}

🔗 شماره شبا:
${CONFIG.PAYMENT.iban}

⚠️ پس از پرداخت، تصویر فیش واریزی را همین‌جا ارسال کنید.`;
}

/*
 * =========================================================
 * پیام طرح الماس بعد از تأیید
 *
 * نکته:
 * اینجا دیگر شماره حساب ارسال نمی‌شود.
 * =========================================================
 */

function diamondPaymentText(req) {
  const calc = req.payload?.calculation || {};
  const total = Number(calc.finalPrice ?? calc.finalCost ?? calc.totalCost ?? req.payload?.totalCost ?? 0);

  if (total > 0) {
    const savedCash = calc.customerCash ?? calc.cashAmount ?? calc.customerPayment ?? calc.payableCash;
    const savedLoan = Number(calc.loanAmount ?? 0);
    // هیچ نسبت ۷۰/۳۰ استفاده نمی‌شود؛ اگر مبلغ نقدی ذخیره نشده باشد،
    // آن را از مبلغ وام پلکانی نارون محاسبه می‌کنیم.
    let cash;
    if (savedCash !== undefined && savedCash !== null && savedCash !== "") {
      cash = Number(savedCash);
    } else if (savedLoan > 0) {
      cash = Math.max(0, total - savedLoan);
    } else if (total <= 100000000) {
      cash = Math.max(0, total - PRICING.getNarvanLoanAmount(total));
    } else {
      cash = total;
    }

    return `🌳 درخواست وام طرح نارون تأیید شد.

🆔 درخواست: ${req.request_code}
💰 هزینه کل سفر: ${money(total)} تومان
🌳 مبلغ وام نارون: ${money(savedLoan || Math.max(0, total - cash))} تومان
💵 مبلغ پرداخت نقدی: ${money(cash)} تومان

✅ درخواست شما توسط مدیر تأیید شد.

⚠️ اطلاعات حساب و شماره کارت در این مرحله مجدداً ارسال نمی‌شود.`;
  }

  return `🌳 درخواست وام طرح نارون تأیید شد.

🆔 درخواست: ${req.request_code}

✅ درخواست شما توسط مدیر تأیید شد.

پس از مشخص شدن مبلغ نهایی، ادامه مراحل پرداخت اطلاع‌رسانی خواهد شد.`;
}

/*
 * =========================================================
 * متن مبلغ محاسبه‌شده برای مشتری
 *
 * این قسمت تنها جایی است که اطلاعات واریز
 * همراه مبلغ محاسبه‌شده برای مشتری ارسال می‌شود.
 * =========================================================
 */

function calculatedPaymentText(req) {
  const payload =
    req.payload || {};

  const calc =
    payload.calculation || {};

  const baseTotal = Number(
    calc.finalPrice ??
    calc.finalCost ??
    calc.totalCost ??
    payload.totalCost ??
    0
  );

  if (baseTotal <= 0) return null;

  const paymentType = req.payment_type || payload.paymentType || "cash";
  const people = Number(payload.adults || 0) + Number(payload.infants || 0) +
    Number(payload.child2to3 || 0) + Number(payload.child3to5 || 0) +
    Number(payload.child5to12 || payload.children || 0);
  const breakdown = Campaign.calculateCustomerTotal(baseTotal, payload.departureDate, people);
  const total = paymentType === "snappay" ? breakdown.customerTotal : breakdown.campaignBase;

  let text = `💰 مبلغ سفر شما محاسبه شد.
━━━━━━━━━━━━━━━━━━
🆔 شماره درخواست: ${req.request_code}
🚍 نوع سفر: ${
    TOUR_NAMES[req.request_type] ||
    "تور"
  }
👤 متقاضی: ${
    req.applicant_name || ""
  }
📱 تلفن: ${
    req.phone || ""
  }
━━━━━━━━━━━━━━━━━━
${paymentType === "snappay" ? `💰 قیمت نهایی قابل پرداخت: ${money(total)} تومان` : `💰 مبلغ پایه سفر: ${money(baseTotal)} تومان\n${breakdown.peakSurcharge ? `📅 اضافه‌بهای تاریخ اوج سفر: ${money(breakdown.peakSurcharge)} تومان\n` : ""}💰 مبلغ پس از اعمال کمپین: ${money(breakdown.campaignBase)} تومان\n💰 مبلغ نهایی قابل پرداخت: ${money(total)} تومان`}
`;

  if (paymentType === "loan") {
    const savedCash = calc.customerCash ?? calc.cashAmount ?? calc.customerPayment ?? calc.payableCash;
    const savedLoan = Number(calc.loanAmount ?? 0);
    let customerCash;
    if (savedCash !== undefined && savedCash !== null && savedCash !== "") {
      customerCash = Number(savedCash);
    } else if (savedLoan > 0) {
      customerCash = Math.max(0, total - savedLoan);
    } else if (total <= 100000000) {
      customerCash = Math.max(0, total - PRICING.getNarvanLoanAmount(total));
    } else {
      customerCash = total;
    }

    text += `
🌳 نوع پرداخت: وام طرح نارون
💳 مبلغ نقدی موردنیاز: ${money(customerCash)} تومان

${paymentInfoText()}

⚠️ این پیام صرفاً جهت اعلام مبلغ و اطلاعات واریز است.
✅ تأیید نهایی درخواست هنوز انجام نشده است.
`;
  } else if (paymentType === "snappay") {
    text += `
📲 نوع پرداخت: اسنپ‌پی چهارقسطه + مانده نقدی
💳 مبلغ نهایی محاسبه‌شده: ${money(total)} تومان

🔗 لینک پرداخت اسنپ‌پی:
${Campaign.SNAPPPAY_URL}

برای پرداخت با اعتبار اسنپ‌پی، از حساب شخصی خودتان وارد شوید. ربات به سقف اعتبار شما دسترسی ندارد.
اگر اعضای خانواده نیز می‌خواهند با حساب خود پرداخت کنند، مبلغ هر پرداخت باید با پشتیبانی هماهنگ و پس از بررسی تراکنش‌ها تأیید شود.

⚠️ ثبت یا اعلام پرداخت به‌تنهایی به معنی تأیید واریز نیست؛ تأیید نهایی پس از بررسی مدیر انجام می‌شود.
`;
  } else {
    text += `
💵 نوع پرداخت: نقدی
💳 مبلغ قابل واریز: ${money(total)} تومان

${paymentInfoText()}

⚠️ این پیام صرفاً جهت اعلام مبلغ و اطلاعات واریز است.
✅ تأیید نهایی درخواست هنوز انجام نشده است.
`;
  }

  return text;
}

/*
 * =========================================================
 * ارسال مبلغ محاسبه‌شده به مشتری
 * =========================================================
 */

async function sendCalculatedAmountToCustomer(
  adminId,
  code
) {
  if (!isAdmin(adminId)) {
    return;
  }

  const r =
    await pool.query(
      "SELECT * FROM requests WHERE request_code=$1",
      [code]
    );

  if (!r.rows.length) {
    await sendMessage(
      adminId,
      "❌ درخواست پیدا نشد."
    );
    return;
  }

  const req = r.rows[0];

  const payload =
    req.payload || {};

  const calc =
    payload.calculation || {};

  const total = Number(
    calc.finalPrice ??
    calc.finalCost ??
    calc.totalCost ??
    payload.totalCost ??
    0
  );

  if (total <= 0) {
    await sendMessage(
      adminId,
      "❌ مبلغ محاسبه‌شده برای این درخواست پیدا نشد."
    );
    return;
  }

  if (req.status === "rejected") {
    await sendMessage(
      adminId,
      "❌ این درخواست قبلاً رد شده است."
    );
    return;
  }

  const customerText =
    calculatedPaymentText(req);

  if (!customerText) {
    await sendMessage(
      adminId,
      "❌ متن مبلغ قابل ارسال ساخته نشد."
    );
    return;
  }

  try {
    await sendMessage(
      req.user_id,
      customerText
    );

    await pool.query(
      `UPDATE requests
       SET payload = payload || $2::jsonb,
           updated_at = NOW()
       WHERE request_code=$1`,
      [
        code,
        JSON.stringify({
          calculationSentToCustomer: true,
          calculationSentAt:
            new Date().toISOString()
        })
      ]
    );

    await sendMessage(
      adminId,
      `✅ مبلغ درخواست ${code} برای مشتری ارسال شد.

💰 مبلغ کل: ${money(total)} تومان

⚠️ درخواست هنوز تأیید نشده است.`
    );

  } catch (e) {
    console.error(
      "Send calculated amount error:",
      e
    );

    await sendMessage(
      adminId,
      `❌ ارسال مبلغ برای مشتری انجام نشد.

${e.message}`
    );
  }
}

/*
 * =========================================================
 * تقویم شمسی و انتخاب سن فرزندان در فرم مشتری
 * =========================================================
 */
const JALALI_MONTHS = ["", "فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور", "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند"];
function jalaliMonthLength(month) {
  if (month >= 1 && month <= 6) return 31;
  if (month >= 7 && month <= 11) return 30;
  return 29; // برای سال جاری شمسی ۱۴۰۵، اسفند ۲۹ روز دارد.
}
function calendarKeyboard(year, month, mode, selectedDate = "", arrivalDate = "") {
  const today = todayJalali();
  const todayYear = Number(today.split("/")[0]);
  const rows = [];
  rows.push([
    { text: "◀️ ماه قبل", callback_data: `TOUR_CAL_NAV_${mode}_${year}_${month}_-1` },
    { text: `${JALALI_MONTHS[month]} ${fa(year)}`, callback_data: "TOUR_CAL_NOOP" },
    { text: "ماه بعد ▶️", callback_data: `TOUR_CAL_NAV_${mode}_${year}_${month}_1` }
  ]);
  rows.push(["ش", "ی", "د", "س", "چ", "پ", "ج"].map(x => ({ text: x, callback_data: "TOUR_CAL_NOOP" })));
  const firstDay = jalaliToDay(`${year}/${String(month).padStart(2,"0")}/01`);
  // مرجع قطعی تقویم: ۱۴۰۵/۰۸/۰۱ جمعه است. چون ستون‌ها از شنبه شروع می‌شوند،
  // جمعه اندیس ۶ دارد. محاسبه اختلاف روزها از این مرجع جلوی جابه‌جایی یک‌روزه را می‌گیرد.
  const anchorDay = jalaliToDay("1405/08/01");
  const offset = ((6 + firstDay - anchorDay) % 7 + 7) % 7;
  const days = jalaliMonthLength(month);
  let row = Array(offset).fill({ text: "·", callback_data: "TOUR_CAL_NOOP" });
  for (let day = 1; day <= days; day++) {
    const date = `${year}/${String(month).padStart(2,"0")}/${String(day).padStart(2,"0")}`;
    const checked = validateTravelDate(date);
    const afterArrival = mode !== "OUT" || !arrivalDate || jalaliToDay(date) > jalaliToDay(arrivalDate);
    const selectable = checked.ok && year === todayYear && afterArrival;
    row.push({
      text: selectedDate === date ? `✅${fa(day)}` : (selectable ? fa(day) : `🚫${fa(day)}`),
      callback_data: selectable ? `TOUR_CAL_DAY_${mode}_${year}_${month}_${day}` : "TOUR_CAL_NOOP"
    });
    if (row.length === 7) { rows.push(row); row = []; }
  }
  if (row.length) { while (row.length < 7) row.push({ text: "·", callback_data: "TOUR_CAL_NOOP" }); rows.push(row); }
  rows.push([{ text: "❌ لغو", callback_data: "TOUR_CANCEL" }]);
  return { inline_keyboard: rows };
}
async function showTourCalendar(chatId, mode, year, month, data = {}, messageId = null) {
  const current = todayJalali().split("/").map(Number);
  year = Number(year || current[0]); month = Number(month || current[1]);
  if (year !== current[0]) year = current[0];
  month = Math.max(1, Math.min(12, month));
  const state = mode === "IN" ? "TOUR_DATE_IN" : "TOUR_DATE_OUT";
  await saveSession(chatId, state, { ...data, calendarMode: mode, calendarYear: year, calendarMonth: month });
  const prompt = mode === "IN"
    ? "📅 تاریخ ورود به مشهد را از تقویم انتخاب کنید:"
    : `📅 تاریخ خروج از مشهد را انتخاب کنید.\nتاریخ ورود: ${data.departureDate || "ثبت نشده"}`;
  const keyboard = calendarKeyboard(year, month, mode, mode === "IN" ? data.departureDate : data.returnDate, data.departureDate || "");
  if (messageId) {
    try {
      await editMessageText(chatId, messageId, prompt, keyboard);
      return;
    } catch (e) {
      console.log("Calendar edit fallback:", e.message);
    }
  }
  await sendMessage(chatId, prompt, keyboard);
}
function childAgeKeyboard(index, total) {
  return { inline_keyboard: [
    [{ text: "👶 زیر ۲ سال", callback_data: `TOUR_CHILD_AGE_${index}_UNDER2` }],
    [{ text: "🧒 ۲ تا کمتر از ۳ سال", callback_data: `TOUR_CHILD_AGE_${index}_AGE2_3` }],
    [{ text: "🧒 ۳ تا کمتر از ۵ سال", callback_data: `TOUR_CHILD_AGE_${index}_AGE3_5` }],
    [{ text: "👦 ۵ تا کمتر از ۱۲ سال", callback_data: `TOUR_CHILD_AGE_${index}_AGE5_12` }],
    [{ text: "❌ لغو درخواست", callback_data: "TOUR_CANCEL" }]
  ] };
}
async function askChildAge(chatId, data) {
  const ages = Array.isArray(data.childAges) ? data.childAges : [];
  const total = Number(data.childCount || 0);
  if (ages.length >= total) {
    const counts = { infants: 0, child2to3: 0, child3to5: 0, child5to12: 0 };
    for (const age of ages) {
      if (age === "under2") counts.infants++;
      else if (age === "2to3") counts.child2to3++;
      else if (age === "3to5") counts.child3to5++;
      else if (age === "5to12") counts.child5to12++;
    }
    await askPayment(chatId, { ...data, ...counts, children: counts.child2to3 + counts.child3to5 + counts.child5to12 });
    return;
  }
  const index = ages.length + 1;
  await saveSession(chatId, "TOUR_CHILD_AGE_PICK", data);
  await sendMessage(chatId, `👨‍👩‍👧‍👦 فرزند ${fa(index)} از ${fa(total)}\n\nسن این فرزند را انتخاب کنید. ربات از همین انتخاب برای محاسبه بلیت و هتل استفاده می‌کند:`, childAgeKeyboard(index, total));
}

/*
 * =========================================================
 * شروع فرم تور
 * =========================================================
 */

async function startTour(chatId, type) {
  await saveSession(chatId, "TOUR_HOTEL_PICK", { tourType: type });
  await sendMessage(
    chatId,
    `🌟 کمپین آف دی‌ماه ۱۴۰۵\n\n${TOUR_NAMES[type]}\n\nابتدا هتل موردنظر را انتخاب کنید. قیمت‌ها برای هر نفر و هر شب هستند:`,
    Campaign.hotelKeyboard()
  );
}

async function askTourOut(
  chatId,
  d,
  calendarMessageId = null
) {
  await saveSession(
    chatId,
    "TOUR_DATE_OUT",
    d
  );

  const now = todayJalali().split("/").map(Number);
  await showTourCalendar(chatId, "OUT", now[0], now[1], d, calendarMessageId);
}

function tourDateEditKeyboard() {
  return { inline_keyboard: [
    [{ text: "✏️ ویرایش تاریخ ورود", callback_data: "TOUR_EDIT_DATE_IN" }],
    [{ text: "✏️ ویرایش تاریخ خروج", callback_data: "TOUR_EDIT_DATE_OUT" }]
  ] };
}

function hasTourConfirmationDetails(data = {}) {
  return data.adults !== undefined && Boolean(data.applicantName) && Boolean(data.phone);
}

async function askNights(
  chatId,
  d
) {
  await saveSession(
    chatId,
    "TOUR_NIGHTS",
    d
  );

  await sendMessage(
    chatId,
    `🌙 تعداد شب اقامت را وارد کنید.\nمثال: ۳\n\n📅 ورود به مشهد: ${d.departureDate || "ثبت نشده"}\n📅 خروج از مشهد: ${d.returnDate || "ثبت نشده"}`,
    backKeyboard()
  );
}

async function askAdults(
  chatId,
  d
) {
  await saveSession(
    chatId,
    "TOUR_ADULTS",
    d
  );

  await sendMessage(
    chatId,
    "👨 تعداد بزرگسال را وارد کنید.\nمثال: ۲",
    backKeyboard()
  );
}

async function askChildren(
  chatId,
  d
) {
  await saveSession(chatId, "TOUR_CHILD_COUNT", d);
  await sendMessage(chatId, "👶 تعداد کل فرزندان زیر ۱۲ سال را وارد کنید (شامل نوزادان).\nاگر فرزندی ندارید، ۰ بفرستید.", backKeyboard());
}

async function askPayment(chatId, d) {
  await saveSession(chatId, "TOUR_PAYMENT", d);
  await sendMessage(chatId, "💳 روش پرداخت را انتخاب کنید:", {
    inline_keyboard: [
      [{ text: "📲 اسنپ‌پی + پرداخت مانده نقدی", callback_data: "TOUR_PAYMENT_SNAPPAY" }],
      [{ text: "💵 پرداخت کامل نقدی", callback_data: "TOUR_PAYMENT_CASH" }],
      [{ text: "🔙 بازگشت", callback_data: "TOUR_BACK" }]
    ]
  });
}

async function askName(
  chatId,
  d
) {
  await saveSession(
    chatId,
    "TOUR_NAME",
    d
  );

  await sendMessage(
    chatId,
    "👤 لطفاً نام و نام خانوادگی خود را وارد کنید.",
    backKeyboard()
  );
}

async function askPhone(
  chatId,
  d
) {
  await saveSession(
    chatId,
    "TOUR_PHONE",
    d
  );

  await sendMessage(
    chatId,
    "📱 شماره تماس را وارد کنید.\nمثال: ۰۹۱۷۷۷۰۰۹۶۱",
    backKeyboard()
  );
}

async function askNational(
  chatId,
  d
) {
  await saveSession(
    chatId,
    "TOUR_NATIONAL",
    d
  );

  await sendMessage(
    chatId,
    "🪪 کد ملی متقاضی اصلی را وارد کنید.",
    backKeyboard()
  );
}

/*
 * =========================================================
 * تأیید نهایی مشتری
 * =========================================================
 */

async function showConfirm(
  chatId,
  d
) {
  let s = `📋 بررسی نهایی درخواست
━━━━━━━━━━━━━━━━━━
🚍 نوع سفر: ${
    TOUR_NAMES[d.tourType]
  }
📅 ورود به مشهد: ${
    d.departureDate
  }
📅 خروج از مشهد: ${
    d.returnDate
  }
🌙 تعداد شب: ${
    d.nights
  }
👨 بزرگسال: ${
    d.adults
  } نفر
👶 نوزاد ۱۰ روزه تا زیر ۲ سال: ${d.infants || 0} نفر
👧 کودک ۲ تا زیر ۳ سال: ${d.child2to3 || 0} نفر
👧 کودک ۳ تا زیر ۵ سال: ${d.child3to5 || 0} نفر
👦 کودک ۵ تا زیر ۱۲ سال: ${d.child5to12 || 0} نفر
🏨 هتل انتخابی: ${d.hotelName || "در انتظار انتخاب مدیر"}
💰 نرخ هتل: ${d.hotelPricePerPersonPerNight ? money(d.hotelPricePerPersonPerNight) + " تومان / هر نفر / هر شب" : "طبق استعلام مدیر"}
💳 پرداخت: ${
    d.paymentType === "snappay"
      ? "📲 اسنپ‌پی + مانده نقدی"
      : "💵 پرداخت کامل نقدی"
  }
👤 نام: ${
    d.applicantName
  }
📱 تلفن: ${
    d.phone
  }
`;

  if (d.paymentType === "loan") {
    s += `🪪 کد ملی: ${
      d.nationalCode
    }\n`;
  }

  s += `━━━━━━━━━━━━━━━━━━
آیا اطلاعات صحیح است؟`;

  await saveSession(
    chatId,
    "TOUR_CONFIRM",
    d
  );

  await sendMessage(
    chatId,
    s,
    {
      inline_keyboard: [
        [
          {
            text: "✅ ارسال درخواست",
            callback_data:
              "TOUR_SUBMIT"
          }
        ],
        [
          {
            text: "✏️ ویرایش تاریخ ورود",
            callback_data: "TOUR_EDIT_DATE_IN"
          }
        ],
        [
          {
            text: "✏️ ویرایش تاریخ خروج",
            callback_data: "TOUR_EDIT_DATE_OUT"
          }
        ],
        [
          {
            text: "✏️ اصلاح سایر اطلاعات",
            callback_data: "TOUR_EDIT"
          }
        ],
        [
          {
            text: "❌ لغو",
            callback_data:
              "TOUR_CANCEL"
          }
        ]
      ]
    }
  );
}

/*
 * =========================================================
 * متن فرم تور
 * =========================================================
 */

async function handleTourText(
  chatId,
  text,
  s
) {
  const d = s.data || {};

  if (s.state === "TOUR_DATE_IN" || s.state === "TOUR_DATE_OUT") {
    await sendMessage(chatId, "لطفاً تاریخ را از تقویم شمسی و با زدن دکمه روز موردنظر انتخاب کنید.", calendarKeyboard(Number(d.calendarYear || todayJalali().split("/")[0]), Number(d.calendarMonth || todayJalali().split("/")[1]), s.state === "TOUR_DATE_IN" ? "IN" : "OUT", s.state === "TOUR_DATE_IN" ? d.departureDate : d.returnDate, d.departureDate || ""));
    return true;
  }

  if (s.state === "TOUR_NIGHTS") {
    const n = Number(
      en(text).replace(/\D/g, "")
    );

    if (
      !Number.isInteger(n) ||
      n <= 0
    ) {
      await sendMessage(
        chatId,
        "❌ تعداد شب صحیح نیست."
      );
      return true;
    }

    await askAdults(
      chatId,
      {
        ...d,
        nights: n
      }
    );

    return true;
  }

  if (s.state === "TOUR_ADULTS") {
    const n = Number(
      en(text).replace(/\D/g, "")
    );

    if (
      !Number.isInteger(n) ||
      n <= 0
    ) {
      await sendMessage(
        chatId,
        "❌ تعداد بزرگسال باید حداقل ۱ نفر باشد."
      );
      return true;
    }

    await askChildren(
      chatId,
      {
        ...d,
        adults: n
      }
    );

    return true;
  }

  if (s.state === "TOUR_CHILD_COUNT") {
    const n = Number(en(text).replace(/\D/g, ""));
    if (!Number.isInteger(n) || n < 0 || n > 10) {
      await sendMessage(chatId, "❌ تعداد فرزندان باید عددی بین ۰ تا ۱۰ باشد.");
      return true;
    }
    const next = { ...d, childCount: n, childAges: [] };
    if (n === 0) {
      await askPayment(chatId, { ...next, infants: 0, child2to3: 0, child3to5: 0, child5to12: 0, children: 0 });
    } else {
      await askChildAge(chatId, next);
    }
    return true;
  }

  if (s.state === "TOUR_NAME") {
    if (text.length < 3) {
      await sendMessage(
        chatId,
        "❌ نام و نام خانوادگی را کامل وارد کنید."
      );
      return true;
    }

    await askPhone(
      chatId,
      {
        ...d,
        applicantName: text
      }
    );

    return true;
  }

  if (s.state === "TOUR_PHONE") {
    const p = normalizePhone(text);

    if (!validPhone(p)) {
      await sendMessage(
        chatId,
        "❌ شماره تماس صحیح نیست."
      );
      return true;
    }

    await askProfileConsent(chatId, {
      ...d,
      phone: p
    });
    return true;
  }

  if (s.state === "TOUR_NATIONAL") {
    const n =
      en(text).replace(/\D/g, "");

    if (!validNational(n)) {
      await sendMessage(
        chatId,
        "❌ کد ملی باید ۱۰ رقم باشد."
      );
      return true;
    }

    await showConfirm(
      chatId,
      {
        ...d,
        nationalCode: n
      }
    );

    return true;
  }

  return false;
}

/*
 * =========================================================
 * ساخت شماره درخواست
 * =========================================================
 */

function requestCode() {
  return `SMT-${Date.now()
    .toString()
    .slice(-6)}${Math.floor(
    Math.random() * 90 + 10
  )}`;
}

/*
 * =========================================================
 * ثبت درخواست مشتری
 * =========================================================
 */

async function submitRequest(chatId) {
  const s =
    await getSession(chatId);

  if (!s) return;

  const d = s.data || {};

  if (!d.departureDate || !d.returnDate || !validTravelDatePair(d.departureDate, d.returnDate)) {
    await sendMessage(chatId, `❌ تاریخ ورود و خروج معتبر نیست یا تاریخ گذشته وارد شده است. لطفاً درخواست را از ابتدا ثبت کنید. فقط تاریخ‌های سال جاری شمسی (${todayJalali().split("/")[0]}) و تاریخ امروز یا آینده پذیرفته می‌شود.`);
    return;
  }

  const code =
    requestCode();

  const info =
    d.messageInfo || {};

  const nationalCode =
    d.nationalCode ||
    d.national_code ||
    "";

  const payload = {
    ...d,
    nationalCode
  };

  await pool.query(
    `INSERT INTO requests(
      request_code,
      user_id,
      chat_id,
      type,
      data,
      username,
      applicant_name,
      phone,
      bale_id,
      request_type,
      payment_type,
      payload,
      status
    )
    VALUES(
      $1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12::jsonb,'pending'
    )`,
    [
      code,
      String(chatId),
      String(chatId),
      d.tourType,
      JSON.stringify(payload),
      info.username || "ندارد",
      d.applicantName,
      d.phone,
      String(chatId),
      d.tourType,
      d.paymentType,
      JSON.stringify(payload)
    ]
  );

  let admin =
    `📋 درخواست جدید سفر
━━━━━━━━━━━━━━━━━━
🆔 ${code}
🚍 ${
      TOUR_NAMES[d.tourType]
    }
📅 ورود: ${
      d.departureDate
    }
📅 خروج: ${
      d.returnDate
    }
🌙 شب: ${
      d.nights
    }
👨 بزرگسال: ${
      d.adults
    }
👶 نوزاد ۱۰ روزه تا زیر ۲ سال: ${d.infants || 0}
👧 کودک ۲ تا زیر ۳ سال: ${d.child2to3 || 0}
👧 کودک ۳ تا زیر ۵ سال: ${d.child3to5 || 0}
👦 کودک ۵ تا زیر ۱۲ سال: ${d.child5to12 || 0}
🏨 هتل: ${d.hotelName || "در انتظار انتخاب"}
💰 نرخ هتل هر نفر / هر شب: ${d.hotelPricePerPersonPerNight ? money(d.hotelPricePerPersonPerNight) : "استعلام مدیر"} تومان
💳 پرداخت: ${
      d.paymentType === "loan"
        ? "🌳 وام طرح نارون"
        : "💵 نقدی"
    }
👤 ${
      d.applicantName
    }
📱 ${
      d.phone
    }
`;

  if (nationalCode) {
    admin += `🪪 کد ملی: ${nationalCode}\n`;
  }

  admin += `👤 بله: ${
    info.username || "ندارد"
  }
🆔 Bale ID: ${chatId}`;

  const buttons = [
    [
      {
        text: "✅ تأیید درخواست",
        callback_data:
          `APPROVE_REQUEST:${code}`
      },
      {
        text: "❌ رد درخواست",
        callback_data:
          `REJECT_REQUEST:${code}`
      }
    ]
  ];

  /*
   * محاسبه ریلی
   */
  if (d.tourType === "RAIL") {
    buttons.push([
      {
        text: "🧮 محاسبه این درخواست",
        callback_data:
          `CALC_REQUEST:${code}`
      }
    ]);
  }

  /*
   * محاسبه تور هوایی
   */
  if (d.tourType === "AIR") {
    buttons.push([
      {
        text: "✈️ محاسبه این درخواست هوایی",
        callback_data:
          `CALC_AIR_REQUEST:${code}`
      }
    ]);
  }

  /*
   * محاسبه تور اتوبوسی
   */
  if (d.tourType === "BUS") {
    buttons.push([
      {
        text: "🚌 محاسبه این درخواست اتوبوسی",
        callback_data:
          `CALC_BUS_REQUEST:${code}`
      }
    ]);
  }

  /*
   * محاسبه فقط هتل
   */
  if (d.tourType === "HOTEL") {
    buttons.push([
      {
        text: "🏨 محاسبه این درخواست هتل",
        callback_data:
          `CALC_HOTEL_REQUEST:${code}`
      }
    ]);
  }

  await sendMessage(
    CONFIG.ADMIN_CHAT_ID,
    admin,
    {
      inline_keyboard:
        buttons
    }
  );

  await clearSession(chatId);

  await sendMessage(
    chatId,
    `✅ درخواست شما ثبت شد.

🆔 شماره درخواست: ${code}

پس از بررسی مدیر، نتیجه به شما اطلاع داده می‌شود.`,
    mainKeyboard()
  );
}

/*
 * =========================================================
 * تأیید درخواست
 *
 * نکته مهم:
 * بعد از تأیید دیگر paymentInfoText()
 * برای مشتری ارسال نمی‌شود.
 * =========================================================
 */

async function approveRequest(
  adminId,
  code
) {
  if (!isAdmin(adminId)) return;

  const r =
    await pool.query(
      "SELECT * FROM requests WHERE request_code=$1",
      [code]
    );

  if (!r.rows.length) {
    await sendMessage(
      adminId,
      "❌ درخواست پیدا نشد."
    );
    return;
  }

  const req = r.rows[0];

  // جلوگیری از ارسال دوباره پیام تأیید و درخواست رسید در اثر فشردن مجدد دکمه
  if (req.status !== "pending") {
    await sendMessage(
      adminId,
      `ℹ️ درخواست ${code} قبلاً بررسی شده است؛ پیام تأیید یا درخواست رسید دوباره ارسال نشد.`
    );
    return;
  }

  const payload =
    req.payload || {};

  await pool.query(
    "UPDATE requests SET status='approved',updated_at=NOW() WHERE request_code=$1 AND status='pending'",
    [code]
  );

  await sendMessage(
    adminId,
    `✅ درخواست ${code} تأیید شد.`
  );

  /*
   * طرح الماس
   */
  if (
    req.payment_type === "loan"
  ) {
    await sendMessage(
      req.user_id,
      diamondPaymentText(req)
    );
  }

  /*
   * نقدی
   */
  else {
    await sendMessage(
      req.user_id,
      `✅ درخواست شما تأیید شد.

🆔 شماره درخواست: ${code}

💵 نوع پرداخت: نقدی`
    );
  }

  /*
   * فقط یک‌بار منتظر رسید می‌مانیم.
   * قبلاً این بخش جداگانه دوباره اجرا می‌شد و پیام رسید
   * برای مشتری دو بار ارسال می‌شد.
   */
  await saveSession(
    req.user_id,
    "PAYMENT_RECEIPT",
    {
      requestCode: code,
      tourType: payload.tourType || req.tour_type || "",
      paymentType: req.payment_type,
      applicantName: req.applicant_name,
      phone: req.phone
    }
  );

  await sendMessage(
    req.user_id,
    `⚠️ پس از پرداخت، تصویر یا فایل رسید واریزی را همین‌جا ارسال کنید.

پس از دریافت رسید، در صورت نیاز از شما لیست مسافران یا همراهان درخواست می‌شود.`
  );
}

/*
 * =========================================================
 * رد درخواست
 * =========================================================
 */

async function rejectRequest(
  adminId,
  code
) {
  if (!isAdmin(adminId)) return;

  const r =
    await pool.query(
      "SELECT * FROM requests WHERE request_code=$1",
      [code]
    );

  if (!r.rows.length) {
    await sendMessage(
      adminId,
      "❌ درخواست پیدا نشد."
    );
    return;
  }

  const req = r.rows[0];

  await pool.query(
    "UPDATE requests SET status='rejected',updated_at=NOW() WHERE request_code=$1",
    [code]
  );

  await sendMessage(
    adminId,
    `❌ درخواست ${code} رد شد.`
  );

  await sendMessage(
    req.user_id,
    `❌ درخواست شما تأیید نشد.

🆔 ${code}
☎️ ${CONFIG.CONTACT.phone}`,
    mainKeyboard()
  );
}

/*
 * =========================================================
 * دریافت رسید
 * =========================================================
 */

async function afterReceipt(
  chatId,
  session
) {
  const d =
    session.data || {};

  await pool.query(
    "UPDATE requests SET status='receipt_received',updated_at=NOW() WHERE request_code=$1",
    [d.requestCode]
  );

  if (
    NEED_PASSENGER_LIST.includes(
      d.tourType
    )
  ) {
    await saveSession(
      chatId,
      "PASSENGER_METHOD",
      d
    );

    await sendMessage(
      chatId,
      `✅ رسید پرداخت دریافت شد.

👥 حالا لطفاً روش ارسال اطلاعات ${
        String(d.tourType || "").startsWith("CARAVAN")
          ? "مسافران"
          : "مسافران / همراهان"
      } را انتخاب کنید.

📱 برای استفاده با موبایل، هر کدام از روش‌های زیر را که برایتان راحت‌تر است انتخاب کنید.`,
      {
        keyboard: [
          [{ text: "✍️ ثبت مرحله‌ای مسافران" }],
          [{ text: "📋 ارسال متن چندنفره" }],
          [{ text: "📷 ارسال عکس لیست" }],
          [{ text: "📎 ارسال فایل لیست" }],
          [{ text: "🔙 بازگشت به منوی اصلی" }]
        ],
        resize_keyboard: true
      }
    );
  } else {
    await clearSession(chatId);

    await sendMessage(
      chatId,
      "✅ رسید پرداخت دریافت شد و درخواست برای ادامه کار ثبت گردید.",
      mainKeyboard()
    );
  }
}

/*
 * =========================================================
 * روش‌های ارسال لیست مسافران
 * =========================================================
 */

function passengerMethodKeyboard() {
  return {
    keyboard: [
      [{ text: "✍️ ثبت مرحله‌ای مسافران" }],
      [{ text: "📋 ارسال متن چندنفره" }],
      [{ text: "📷 ارسال عکس لیست" }],
      [{ text: "📎 ارسال فایل لیست" }],
      [{ text: "🔙 بازگشت به منوی اصلی" }]
    ],
    resize_keyboard: true
  };
}

function passengerInputKeyboard() {
  return {
    keyboard: [
      [{ text: "➕ افزودن مسافر" }, { text: "✅ تکمیل لیست" }],
      [{ text: "🔙 بازگشت به انتخاب روش" }]
    ],
    resize_keyboard: true
  };
}

async function startPassengerStep(chatId, session) {
  const d = session.data || {};
  await saveSession(chatId, "PASSENGER_STEP", {
    ...d,
    passengers: [],
    passengerDraft: {},
    passengerStep: "name"
  });

  await sendMessage(
    chatId,
    `👤 مسافر اول

① نام و نام خانوادگی را وارد کنید.

مثال: علی رضایی`,
    passengerInputKeyboard()
  );
}

async function finishPassengerList(chatId, data) {
  const good = Array.isArray(data.passengers) ? data.passengers : [];

  if (!good.length) {
    await sendMessage(chatId, "❌ هنوز هیچ مسافری ثبت نشده است.");
    return false;
  }

  await sendMessage(
    CONFIG.ADMIN_CHAT_ID,
    `📋 لیست همراهان/مسافران\n🆔 درخواست: ${data.requestCode}\n👤 کاربر: ${data.applicantName || ""}\n📱 ${data.phone || ""}\n\n` +
      good.map((x, i) => `${i + 1}. ${x.name} | ${x.nationalCode} | ${x.birthDate}`).join("\n")
  );

  await pool.query(
    "UPDATE requests SET status='passenger_received',payload=payload || $2::jsonb,updated_at=NOW() WHERE request_code=$1",
    [data.requestCode, JSON.stringify({ passengers: good })]
  );

  await clearSession(chatId);
  await sendMessage(
    chatId,
    "✅ لیست با موفقیت دریافت و برای مدیر ارسال شد.",
    mainKeyboard()
  );
  return true;
}

async function handlePassengerStepText(chatId, text, session) {
  const d = session.data || {};
  const step = d.passengerStep || "name";
  const draft = { ...(d.passengerDraft || {}) };
  const passengers = Array.isArray(d.passengers) ? [...d.passengers] : [];

  if (text === "🔙 بازگشت به انتخاب روش") {
    await saveSession(chatId, "PASSENGER_METHOD", { ...d });
    await sendMessage(chatId, "👥 روش ارسال اطلاعات را انتخاب کنید.", passengerMethodKeyboard());
    return true;
  }

  if (text === "➕ افزودن مسافر") {
    if (step !== "name" || Object.keys(draft).length) {
      await sendMessage(chatId, "ℹ️ ابتدا اطلاعات مسافر فعلی را کامل کنید.");
      return true;
    }
    await sendMessage(chatId, `👤 مسافر ${passengers.length + 1}\n\nنام و نام خانوادگی را وارد کنید.`);
    return true;
  }

  if (text === "✅ تکمیل لیست") {
    if (step !== "name" || Object.keys(draft).length) {
      await sendMessage(chatId, "❌ اطلاعات مسافر فعلی کامل نشده است.");
      return true;
    }
    return finishPassengerList(chatId, d);
  }

  if (step === "name") {
    if (!text.trim()) {
      await sendMessage(chatId, "❌ نام و نام خانوادگی را وارد کنید.");
      return true;
    }
    await saveSession(chatId, "PASSENGER_STEP", { ...d, passengerDraft: { name: text.trim() }, passengerStep: "national" });
    await sendMessage(chatId, "🪪 کد ملی را وارد کنید.");
    return true;
  }

  if (step === "national") {
    const nc = en(text).replace(/\D/g, "");
    if (!validNational(nc)) {
      await sendMessage(chatId, "❌ کد ملی صحیح نیست. لطفاً کد ملی ۱۰ رقمی را وارد کنید.");
      return true;
    }
    await saveSession(chatId, "PASSENGER_STEP", { ...d, passengerDraft: { ...draft, nationalCode: nc }, passengerStep: "birth" });
    await sendMessage(chatId, "🎂 تاریخ تولد را به شکل سال/ماه/روز وارد کنید؛ نمونه: 1362/07/16 یا ۱۳۶۲/۰۷/۱۶. اعداد فارسی و انگلیسی هر دو پذیرفته می‌شوند.");
    return true;
  }

  if (step === "birth") {
    const bd = normalizeDate(text);
    if (!bd) {
      await sendMessage(chatId, "❌ تاریخ تولد صحیح نیست. نمونه صحیح: 1362/07/16 یا ۱۳۶۲/۰۷/۱۶ (سال/ماه/روز).");
      return true;
    }
    passengers.push({ name: draft.name, nationalCode: draft.nationalCode, birthDate: bd });
    const next = { ...d, passengers, passengerDraft: {}, passengerStep: "name" };
    await saveSession(chatId, "PASSENGER_STEP", next);
    await sendMessage(chatId, `✅ مسافر ${passengers.length} ثبت شد.\n\nبرای ادامه، «➕ افزودن مسافر» را بزنید یا اگر تمام شد «✅ تکمیل لیست» را انتخاب کنید.`, passengerInputKeyboard());
    return true;
  }

  return true;
}

/*
 * =========================================================
 * متن لیست مسافران
 * =========================================================
 */

async function handlePassengerText(
  chatId,
  text,
  session
) {
  if (
    session.state !==
    "PASSENGER_LIST"
  ) {
    return false;
  }

  const lines =
    text
      .split(/\r?\n/)
      .map(x => x.trim())
      .filter(Boolean);

  if (!lines.length) {
    await sendMessage(
      chatId,
      "❌ لیست خالی است."
    );
    return true;
  }

  const good = [];

  for (const line of lines) {
    const p =
      line
        .split("|")
        .map(x => x.trim());

    if (p.length !== 3) {
      await sendMessage(
        chatId,
        `❌ این خط صحیح نیست:
${line}

فرمت:
نام و نام خانوادگی | کد ملی | ۱۳۶۲/۰۶/۱۷`
      );
      return true;
    }

    const nc =
      en(p[1].replace(/^\s*(?:کد ملی)\s*:\s*/i, "")).replace(
        /\D/g,
        ""
      );

    const bd =
      normalizeDate(p[2].replace(/^\s*(?:تاریخ تولد)\s*:\s*/i, ""));

    if (
      !p[0] ||
      !validNational(nc) ||
      !bd
    ) {
      await sendMessage(
        chatId,
        `❌ اطلاعات این خط صحیح نیست:
${line}`
      );
      return true;
    }

    good.push({
      name: p[0],
      nationalCode: nc,
      birthDate: bd
    });
  }

  await sendMessage(
    CONFIG.ADMIN_CHAT_ID,
    `📋 لیست همراهان/مسافران
🆔 درخواست: ${
      session.data.requestCode
    }
👤 کاربر: ${
      session.data.applicantName
    }
📱 ${
      session.data.phone
    }

` +
      good
        .map(
          (x, i) =>
            `${i + 1}. ${x.name} | ${x.nationalCode} | ${x.birthDate}`
        )
        .join("\n")
  );

  await pool.query(
    "UPDATE requests SET status='passenger_received',payload=payload || $2::jsonb,updated_at=NOW() WHERE request_code=$1",
    [
      session.data.requestCode,
      JSON.stringify({
        passengers: good
      })
    ]
  );

  await clearSession(chatId);

  await sendMessage(
    chatId,
    "✅ لیست با موفقیت دریافت و برای مدیر ارسال شد.",
    mainKeyboard()
  );

  return true;
}

/*
 * =========================================================
 * دریافت فایل و تصویر
 * =========================================================
 */

/*
 * =========================================================
 * بازخورد بعد از سفر
 * =========================================================
 */

const BASE_FEEDBACK_ITEMS = [
  "⭐ رضایت کلی شما از سفر",
  "🏨 کیفیت هتل",
  "👨‍💼 رفتار و برخورد کارکنان هتل",
  "🛏️ وضعیت و نظافت اتاق",
  "🍽️ کیفیت غذا و مهمان‌نوازی",
  "📍 موقعیت هتل و دسترسی به حرم",
  "💰 تناسب قیمت با کیفیت خدمات",
  "🤝 پشتیبانی و پاسخگویی سفر مشهد توس"
];

function getFeedbackItems(reqOrData) {
  const paymentType = String(reqOrData?.payment_type || reqOrData?.paymentType || "").toUpperCase();
  const isDiamond = paymentType === "LOAN" || paymentType === "DIAMOND" || paymentType === "CREDIT" ||
    String(reqOrData?.tourType || reqOrData?.type || "").includes("الماس");

  if (!isDiamond) return BASE_FEEDBACK_ITEMS;

  return [
    ...BASE_FEEDBACK_ITEMS,
    "💎 تجربه شما از طرح الماس شهر بهشت"
  ];
}

// برای سازگاری با بخش‌های قبلی کد
const FEEDBACK_ITEMS = BASE_FEEDBACK_ITEMS;

function feedbackRatingKeyboard(index, requestCode) {
  return {
    inline_keyboard: [
      [1, 2, 3, 4, 5].map(n => ({
        text: `${n} ⭐`,
        callback_data: `FEEDBACK_RATE:${requestCode}:${index}:${n}`
      }))
    ]
  };
}

async function startFeedback(req) {
  const payload = req.payload || {};
  const code = req.request_code;
  const chatId = req.user_id;

  const feedbackItems = getFeedbackItems(req);

  await saveSession(chatId, "FEEDBACK_RATING", {
    requestCode: code,
    applicantName: req.applicant_name || "",
    feedback: {},
    feedbackItems,
    itemIndex: 0
  });

  await sendMessage(
    chatId,
    `🌹 ${req.applicant_name || "همراه گرامی"}\n\nسفر شما به مشهد به پایان رسیده است.\nخوشحال می‌شویم چند دقیقه وقت بگذارید و تجربه سفرتان را با ما در میان بگذارید. 🙏\n\nاین نظرها به ما کمک می‌کند خدمات و هتل‌های بهتر و باکیفیت‌تری به زائران ارائه کنیم.\n\n${feedbackItems[0]}\n\nاز ۱ تا ۵ امتیاز بدهید:`,
    feedbackRatingKeyboard(0, code)
  );
}

async function finishFeedback(chatId, data, publishConsent) {
  const feedback = data.feedback || {};
  const code = data.requestCode;
  const feedbackItems = data.feedbackItems || BASE_FEEDBACK_ITEMS;

  const r = await pool.query(
    "SELECT * FROM requests WHERE request_code=$1 AND user_id=$2 LIMIT 1",
    [code, String(chatId)]
  );

  if (!r.rows.length) {
    await clearSession(chatId);
    await sendMessage(chatId, "❌ درخواست مربوط به این نظرسنجی پیدا نشد.", mainKeyboard());
    return;
  }

  const current = r.rows[0].payload || {};
  const finalFeedback = {
    ...feedback,
    publishConsent: publishConsent === true,
    completedAt: new Date().toISOString()
  };

  await pool.query(
    `UPDATE requests
     SET payload = payload || $2::jsonb, updated_at=NOW()
     WHERE request_code=$1`,
    [code, JSON.stringify({ feedback: finalFeedback, feedbackCompleted: true })]
  );

  let adminText = `🌟 بازخورد جدید مشتری پس از سفر\n━━━━━━━━━━━━━━━━━━\n🆔 درخواست: ${code}\n👤 ${r.rows[0].applicant_name || data.applicantName || ""}\n\n`;
  feedbackItems.forEach((item, i) => {
    const key = String(i);
    if (feedback[key]) adminText += `${item}: ${feedback[key]} از ۵ ⭐\n`;
  });
  if (feedback.text) adminText += `\n✍️ نظر مشتری:\n${feedback.text}\n`;
  adminText += `\n📢 اجازه انتشار با نام کوچک: ${publishConsent ? "✅ بله" : "❌ خیر"}`;
  if (publishConsent) {
    adminText += `\n\n📌 این نظر در صورت تأیید مدیر، برای انتشار در کانال مناسب است.`;
  }

  await sendMessage(CONFIG.ADMIN_CHAT_ID, adminText);
  await clearSession(chatId);
  await sendMessage(
    chatId,
    "🙏 از اینکه تجربه سفرتان را با «سفر مشهد توس» در میان گذاشتید، صمیمانه سپاسگزاریم.\n\nنظرات شما برای بهتر شدن خدمات ما بسیار ارزشمند است. 🌹\n\nامیدواریم دوباره افتخار همراهی شما را داشته باشیم.\n\n✨ سفر مشهد توس | شهر بهشت",
    mainKeyboard()
  );
}

async function handleFeedbackText(chatId, text, session) {
  const d = session.data || {};

  if (session.state === "FEEDBACK_TEXT") {
    if (text === "⏭️ فعلاً ندارم") {
      await saveSession(chatId, "FEEDBACK_MEDIA", d);
      await sendMessage(chatId, "🎤 اگر فایل صوتی یا 📷 عکس یادگاری از سفرتان دارید، همین‌جا ارسال کنید.\n\nاگر موردی ندارید، گزینه «⏭️ ادامه» را بزنید.", {
        keyboard: [[{ text: "⏭️ ادامه" }]],
        resize_keyboard: true
      });
      return true;
    }

    if (!text.trim()) return true;

    const feedback = { ...(d.feedback || {}), text: text.trim() };
    await saveSession(chatId, "FEEDBACK_MEDIA", { ...d, feedback });
    await sendMessage(chatId, "🎤 اگر فایل صوتی یا 📷 عکس یادگاری از سفرتان دارید، همین‌جا ارسال کنید.\n\nاگر موردی ندارید، گزینه «⏭️ ادامه» را بزنید.", {
      keyboard: [[{ text: "⏭️ ادامه" }]],
      resize_keyboard: true
    });
    return true;
  }

  if (session.state === "FEEDBACK_MEDIA") {
    if (text === "⏭️ ادامه") {
      await saveSession(chatId, "FEEDBACK_CONSENT", d);
      await sendMessage(chatId, "📢 آیا اجازه می‌دهید نظر یا عکس شما با نام کوچک در کانال «سفر مشهد توس» منتشر شود؟", {
        inline_keyboard: [
          [{ text: "✅ بله، با افتخار", callback_data: `FEEDBACK_CONSENT_YES:${d.requestCode}` }],
          [{ text: "❌ خیر، فقط برای بررسی داخلی", callback_data: `FEEDBACK_CONSENT_NO:${d.requestCode}` }]
        ]
      });
      return true;
    }
    return true;
  }

  return false;
}

async function runFeedbackScheduler() {
  try {
    const r = await pool.query(`
      SELECT request_code, user_id, applicant_name, payload, status
      FROM requests
      WHERE status IN ('approved','receipt_received','passenger_received','completed','confirmed','paid')
        AND COALESCE(payload->>'returnDate', payload->>'return_date', payload->>'checkoutDate') IS NOT NULL
        AND COALESCE(payload->>'feedbackInvited','false') <> 'true'
        AND COALESCE(payload->>'feedbackCompleted','false') <> 'true'
    `);

    const today = todayJalali();
    const todayDay = jalaliToDay(today);

    // برای جلوگیری از هجوم پیام‌ها پس از راه‌اندازی مجدد، در هر نوبت
    // حداکثر ۵ دعوت‌نامه ارسال می‌شود؛ بقیه در نوبت‌های بعدی بررسی می‌شوند.
    let sentThisRun = 0;
    const MAX_FEEDBACK_INVITES_PER_RUN = 5;

    for (const req of r.rows) {
      if (sentThisRun >= MAX_FEEDBACK_INVITES_PER_RUN) break;
      const payload = req.payload || {};
      let returnDate;
      let returnDay;
      try {
        returnDate = normalizeDate(payload.returnDate || payload.return_date || payload.checkoutDate);
        if (!returnDate) continue;
        returnDay = jalaliToDay(returnDate);
      } catch (dateError) {
        console.error("❌ Feedback skipped: invalid return date for", req.request_code, dateError.message);
        continue;
      }

      if (todayDay <= returnDay) continue;

      await pool.query(
        `UPDATE requests SET payload=payload || $2::jsonb, updated_at=NOW() WHERE request_code=$1`,
        [req.request_code, JSON.stringify({ feedbackInvited: true })]
      );

      try {
        if (!req.user_id) throw new Error("برای درخواست شناسه کاربر ثبت نشده است.");
        await startFeedback(req);
        sentThisRun += 1;
      } catch (e) {
        console.error("❌ Feedback send error:", req.request_code, e.message);
        const blocked = /bot was blocked by the user|bot was kicked|Forbidden/i.test(String(e.message || ""));
        await pool.query(
          `UPDATE requests SET payload=payload || $2::jsonb, updated_at=NOW() WHERE request_code=$1`,
          [req.request_code, JSON.stringify(blocked
            ? { feedbackInvited: true, feedbackDeliveryUnavailable: true }
            : { feedbackInvited: false })]
        );
      }
    }
  } catch (e) {
    console.error("❌ Feedback scheduler error:", e.message);
  }
}

async function handleMedia(
  message,
  session
) {
  const chatId =
    getChatId(message);

  /*
   * رسید پرداخت - تصویر
   */
  if (
    message.photo?.length &&
    session?.state ===
      "PAYMENT_RECEIPT"
  ) {
    const photo =
      message.photo[
        message.photo.length - 1
      ];

    await sendPhoto(
      CONFIG.ADMIN_CHAT_ID,
      photo.file_id,
      `🧾 رسید پرداخت
🆔 درخواست: ${
        session.data.requestCode
      }
👤 ${
        session.data.applicantName
      }
📱 ${
        session.data.phone
      }`
    );

    await afterReceipt(
      chatId,
      session
    );

    return true;
  }

  /*
   * رسید پرداخت - فایل
   */
  if (
    message.document?.file_id &&
    session?.state ===
      "PAYMENT_RECEIPT"
  ) {
    await sendDocument(
      CONFIG.ADMIN_CHAT_ID,
      message.document.file_id,
      `🧾 رسید پرداخت
🆔 درخواست: ${
        session.data.requestCode
      }
👤 ${
        session.data.applicantName
      }`
    );

    await afterReceipt(
      chatId,
      session
    );

    return true;
  }

  /*
   * لیست مسافران - تصویر
   */
  if (
    message.photo?.length &&
    session?.state ===
      "PASSENGER_LIST"
  ) {
    const p =
      message.photo[
        message.photo.length - 1
      ];

    await sendPhoto(
      CONFIG.ADMIN_CHAT_ID,
      p.file_id,
      `📋 تصویر لیست مسافران
🆔 درخواست: ${
        session.data.requestCode
      }`
    );

    await pool.query(
      "UPDATE requests SET status='passenger_received',updated_at=NOW() WHERE request_code=$1",
      [
        session.data.requestCode
      ]
    );

    await clearSession(chatId);

    await sendMessage(
      chatId,
      "✅ تصویر لیست دریافت و برای مدیر ارسال شد.",
      mainKeyboard()
    );

    return true;
  }

  /*
   * لیست مسافران - فایل
   */
  if (
    message.document?.file_id &&
    session?.state ===
      "PASSENGER_LIST"
  ) {
    await sendDocument(
      CONFIG.ADMIN_CHAT_ID,
      message.document.file_id,
      `📋 فایل لیست مسافران
🆔 درخواست: ${
        session.data.requestCode
      }`
    );

    await pool.query(
      "UPDATE requests SET status='passenger_received',updated_at=NOW() WHERE request_code=$1",
      [
        session.data.requestCode
      ]
    );

    await clearSession(chatId);

    await sendMessage(
      chatId,
      "✅ فایل لیست دریافت و برای مدیر ارسال شد.",
      mainKeyboard()
    );

    return true;
  }

  /*
   * بازخورد - عکس یادگاری
   */
  if (message.photo?.length && (session?.state === "FEEDBACK_MEDIA" || session?.state === "FEEDBACK_TEXT")) {
    const p = message.photo[message.photo.length - 1];
    const d = session.data || {};
    const feedback = { ...(d.feedback || {}) };
    feedback.photos = [...(feedback.photos || []), p.file_id];
    await saveSession(chatId, "FEEDBACK_MEDIA", { ...d, feedback });
    await sendPhoto(CONFIG.ADMIN_CHAT_ID, p.file_id, `📷 عکس یادگاری مشتری\n🆔 درخواست: ${d.requestCode}\n👤 ${d.applicantName || ""}`);
    await sendMessage(chatId, "✅ عکس دریافت شد. اگر عکس یا فایل صوتی دیگری دارید ارسال کنید؛ در غیر این صورت «⏭️ ادامه» را بزنید.", {
      keyboard: [[{ text: "⏭️ ادامه" }]], resize_keyboard: true
    });
    return true;
  }

  /*
   * بازخورد - پیام صوتی
   */
  if ((message.voice?.file_id || message.audio?.file_id) && (session?.state === "FEEDBACK_MEDIA" || session?.state === "FEEDBACK_TEXT")) {
    const d = session.data || {};
    const feedback = { ...(d.feedback || {}) };
    const fileId = message.voice?.file_id || message.audio?.file_id;
    feedback.voices = [...(feedback.voices || []), fileId];
    await saveSession(chatId, "FEEDBACK_MEDIA", { ...d, feedback });
    await sendVoice(CONFIG.ADMIN_CHAT_ID, fileId, `🎤 پیام صوتی مشتری\n🆔 درخواست: ${d.requestCode}\n👤 ${d.applicantName || ""}`);
    await sendMessage(chatId, "✅ فایل صوتی دریافت شد. اگر مورد دیگری دارید ارسال کنید؛ در غیر این صورت «⏭️ ادامه» را بزنید.", {
      keyboard: [[{ text: "⏭️ ادامه" }]], resize_keyboard: true
    });
    return true;
  }

  return false;
}

/*
 * =========================================================
 * منوی محاسبات مدیر
 * =========================================================
 */

function managerCalcMenu(
  canSendAmount = false,
  requestCode = ""
) {
  const rows = [
    [
      {
        text: "🚆 محاسبه تور ریلی",
        callback_data:
          "ADMIN_RAIL_CALC"
      }
    ],
    [
      {
        text: "✈️ محاسبه دستی تور هوایی",
        callback_data:
          "ADMIN_MANUAL_AIR"
      }
    ],
    [
      {
        text: "🚌 محاسبه دستی تور اتوبوسی",
        callback_data:
          "ADMIN_MANUAL_BUS"
      }
    ],
    [
      {
        text: "🚍 محاسبه دستی کاروان اتوبوسی",
        callback_data:
          "ADMIN_MANUAL_CARAVAN_BUS"
      }
    ],
    [
      {
        text: "🚆 محاسبه دستی کاروان ریلی",
        callback_data:
          "ADMIN_MANUAL_CARAVAN_RAIL"
      }
    ]
  ];

  rows.push([
    {
      text: narvanEnabledCache ? "🌳 وام نارون: فعال ✅" : "🌳 وام نارون: غیرفعال ⛔",
      callback_data: "ADMIN_NARVAN_STATUS"
    }
  ]);
  rows.push([
    {
      text: diamondEnabledCache ? "💎 وام الماس: فعال ✅" : "💎 وام الماس: غیرفعال ⛔",
      callback_data: "ADMIN_DIAMOND_STATUS"
    }
  ]);
  rows.push([
    {
      text: narvanOverLimitEnabledCache ? "🔓 وام بالای ۱۰۰ میلیون: مجاز ✅" : "🔒 وام بالای ۱۰۰ میلیون: غیرمجاز ⛔",
      callback_data: "ADMIN_NARVAN_OVER_LIMIT"
    }
  ]);

  if (
    canSendAmount &&
    requestCode
  ) {
    rows.push([
      {
        text: "📨 ارسال مبلغ برای مشتری",
        callback_data:
          `SEND_CALC_AMOUNT:${requestCode}`
      }
    ]);
  }

  rows.push([
    {
      text: "🔙 خروج",
      callback_data:
        "ADMIN_CALC_EXIT"
    }
  ]);

  return {
    inline_keyboard: rows
  };
}

/*
 * =========================================================
 * شروع محاسبه ریلی
 * =========================================================
 */

async function startRailCalc(
  chatId,
  prefill = {}
) {
  await saveSession(
    chatId,
    "RAIL_ROUTE",
    prefill
  );

  await sendMessage(
    chatId,
    "🧮 محاسبه داخلی تور ریلی\n\nابتدا مسیر را انتخاب کنید:",
    {
      inline_keyboard: [
        [
          {
            text: "🚆 اهواز ↔ مشهد",
            callback_data:
              "RAIL_ROUTE:AHVAZ"
          }
        ],
        [
          {
            text: "🚆 شیراز ↔ مشهد",
            callback_data:
              "RAIL_ROUTE:SHIRAZ"
          }
        ],
        [
          {
            text: "🔙 خروج",
            callback_data:
              "ADMIN_CALC_EXIT"
          }
        ]
      ]
    }
  );
}

/*
 * =========================================================
 * متن محاسبه ریلی
 * =========================================================
 */

async function railText(
  chatId,
  text,
  s
) {
  const d =
    s.data || {};

  const v =
    Number(
      en(text).replace(
        /\D/g,
        ""
      )
    );

  if (s.state === "RAIL_MANUAL_PROFIT") {
    if (v < 2500000 || v > 3000000) { await sendMessage(chatId, "❌ سود باید بین ۲٬۵۰۰٬۰۰۰ تا ۳٬۰۰۰٬۰۰۰ تومان باشد."); return true; }
    const result = PRICING.calculateRailTour({ ...d, manualProfit: v, paymentType: d.paymentType === "snappay" ? "snappay" : "cash", childHotelPercent: 50, childTicketPercent: Number(d.childTicketPercent || trainChildTicketPercentCache), useCustomChildPercent: Boolean(d.useCustomChildPercent), berthOption: d.berthOption || "بدون اجاره" });
    if (d.requestCode) await pool.query("UPDATE requests SET payload = payload || $2::jsonb, updated_at = NOW() WHERE request_code=$1", [d.requestCode, JSON.stringify({ calculation: result, totalCost: result.finalPrice, calculatedAt: new Date().toISOString() })]);
    await saveSession(chatId, "ADMIN_CALC", { ...d, calculation: result });
    let out = PRICING.formatRailCalculation(result);
    if (d.requestCode) out += `\n\n🆔 درخواست: ${d.requestCode}\n👤 متقاضی: ${d.applicantName || ""}\n📱 تلفن: ${d.phone || ""}`;
    await sendMessage(chatId, out, managerCalcMenu(Boolean(d.requestCode), d.requestCode || ""));
    return true;
  }

  if (
    s.state ===
    "RAIL_ADULTS"
  ) {
    if (v <= 0) {
      await sendMessage(
        chatId,
        "❌ تعداد بزرگسال صحیح نیست."
      );
      return true;
    }

    await saveSession(chatId, "RAIL_INFANTS", { ...d, adults: v });
    await sendMessage(chatId, "👶 تعداد نوزاد ۱۰ روزه تا زیر ۲ سال را وارد کنید (بدون بلیت قطار؛ اگر ندارید ۰):");

    return true;
  }

  if (s.state === "RAIL_INFANTS") {
    if (v < 0) { await sendMessage(chatId, "❌ تعداد نوزاد صحیح نیست."); return true; }
    await saveSession(chatId, "RAIL_CHILD_2_3", { ...d, infants: v });
    await sendMessage(chatId, "👧 تعداد کودک ۲ تا زیر ۳ سال را وارد کنید (اگر ندارید ۰):"); return true;
  }
  if (s.state === "RAIL_CHILD_2_3") {
    if (v < 0) { await sendMessage(chatId, "❌ تعداد کودک صحیح نیست."); return true; }
    await saveSession(chatId, "RAIL_CHILD_3_5", { ...d, child2to3: v });
    await sendMessage(chatId, "👧 تعداد کودک ۳ تا زیر ۵ سال را وارد کنید (اگر ندارید ۰):"); return true;
  }
  if (s.state === "RAIL_CHILD_3_5") {
    if (v < 0) { await sendMessage(chatId, "❌ تعداد کودک صحیح نیست."); return true; }
    await saveSession(chatId, "RAIL_CHILD_5_12", { ...d, child3to5: v });
    await sendMessage(chatId, "👦 تعداد کودک ۵ تا کمتر از ۱۲ سال را وارد کنید (اگر ندارید ۰):"); return true;
  }
  if (s.state === "RAIL_CHILD_5_12") {
    if (v < 0) { await sendMessage(chatId, "❌ تعداد کودک صحیح نیست."); return true; }
    await saveSession(chatId, "RAIL_NIGHTS", { ...d, child5to12: v, children: Number(d.child2to3 || 0) + Number(d.child3to5 || 0) + v, childTicketPercent: trainChildTicketPercentCache });
    await sendMessage(chatId, "🌙 تعداد شب اقامت را وارد کنید:"); return true;
  }

  if (
    s.state ===
    "RAIL_CHILDREN"
  ) {
    if (v < 0) {
      await sendMessage(
        chatId,
        "❌ تعداد کودک صحیح نیست."
      );
      return true;
    }

    await saveSession(
      chatId,
      "RAIL_NIGHTS",
      {
        ...d,
        children: v
      }
    );

    await sendMessage(
      chatId,
      "🌙 تعداد شب اقامت را وارد کنید:"
    );

    return true;
  }

  if (
    s.state ===
    "RAIL_NIGHTS"
  ) {
    if (v <= 0) {
      await sendMessage(
        chatId,
        "❌ تعداد شب صحیح نیست."
      );
      return true;
    }

    if (Number(d.hotelPricePerPersonPerNight || 0) > 0) {
      const selectedTrain = PRICING.getTrainsForRoute(d.route || "AHVAZ").find(t => t.key === d.trainKey);
      const defaultPercent = Number(selectedTrain?.childTicketPercent || trainChildTicketPercentCache);
      await saveSession(chatId, "RAIL_CHILD_PERCENT_INPUT", { ...d, nights: v, childTicketPercent: defaultPercent, useCustomChildPercent: false });
      await sendMessage(chatId, `🏨 هتل انتخابی ${d.hotelName || "مشتری"} و نرخ آن از درخواست دریافت شد؛ نیازی به ورود دوباره مبلغ هتل نیست.\n🎫 نرخ کودک قطار ${defaultPercent}٪ است. برای نرخ ثبت‌شده عدد ۰ یا درصد دلخواه ۱ تا ۱۰۰ را وارد کنید.`);
    } else {
      await saveSession(chatId, "RAIL_HOTEL", { ...d, nights: v });
      await sendMessage(chatId, "🏨 قیمت هتل هر نفر / هر شب را وارد کنید.\nمثال: ۲۲۰۰۰۰۰");
    }

    return true;
  }

  if (
    s.state ===
    "RAIL_HOTEL"
  ) {
    if (v <= 0) {
      await sendMessage(
        chatId,
        "❌ قیمت هتل صحیح نیست."
      );
      return true;
    }

    const selectedTrain = PRICING.getTrainsForRoute(d.route || "AHVAZ").find(t => t.key === d.trainKey);
    const defaultPercent = Number(selectedTrain?.childTicketPercent || trainChildTicketPercentCache);
    await saveSession(chatId, "RAIL_CHILD_PERCENT_INPUT", { ...d, hotelPricePerPersonPerNight: v, childTicketPercent: defaultPercent, useCustomChildPercent: false });
    await sendMessage(chatId, `🎫 نرخ کودک این قطار: ${defaultPercent}٪ (بر اساس نرخ ثبت‌شده)

برای استفاده از نرخ دقیق ثبت‌شده کودک، عدد ۰ را بفرستید.
برای محاسبه با درصد دلخواه، عددی بین ۱ تا ۱۰۰ وارد کنید. درصد دلخواه برای محاسبات بعدی ذخیره می‌شود.`);

    return true;
  }

  if (s.state === "RAIL_CHILD_PERCENT_INPUT") {
    if (v < 0 || v > 100) {
      await sendMessage(chatId, "❌ عدد باید ۰ تا ۱۰۰ باشد. عدد ۰ یعنی استفاده از نرخ ثبت‌شده قطار.");
      return true;
    }
    let next;
    if (v === 0) {
      const selectedTrain = PRICING.getTrainsForRoute(d.route || "AHVAZ").find(t => t.key === d.trainKey);
      next = { ...d, childTicketPercent: Number(selectedTrain?.childTicketPercent || trainChildTicketPercentCache), useCustomChildPercent: false };
      await saveSession(chatId, "RAIL_PAYMENT", next);
      if (next.requestCode) {
        await saveSession(chatId, "RAIL_MANUAL_PROFIT", next);
        await sendMessage(chatId, "📈 سود سفر برای هر نفر را وارد کنید (۲٬۵۰۰٬۰۰۰ تا ۳٬۰۰۰٬۰۰۰ تومان):");
      } else {
        await sendMessage(chatId, "نوع محاسبه را از منوی محاسبات مدیر انتخاب کنید.");
      }
      return true;
    }
    trainChildTicketPercentCache = v;
    await pool.query(`INSERT INTO narvan_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value, updated_at=NOW()`, ["train_child_ticket_percent", String(v)]);
    next = { ...d, childTicketPercent: v, useCustomChildPercent: true };
    await saveSession(chatId, "RAIL_PAYMENT", next);
    if (next.requestCode) {
      await saveSession(chatId, "RAIL_MANUAL_PROFIT", next);
      await sendMessage(chatId, `✅ درصد کودک ${v}٪ ثبت شد. سود سفر برای هر نفر را وارد کنید (۲٬۵۰۰٬۰۰۰ تا ۳٬۰۰۰٬۰۰۰ تومان):`);
    } else {
      await sendMessage(chatId, `✅ درصد دلخواه کودک روی ${v}٪ ذخیره شد.`);
    }
    return true;
  }

  return false;
}

/*
 * =========================================================
 * محاسبات دستی
 * =========================================================
 */

async function continueAirCampaignPricing(chatId, data) {
  const d = data || {};
  if (d.requestCode && Number(d.hotelAdult || 0) > 0) {
    await saveSession(chatId, "MAN_AIR_CAMPAIGN_PROFIT", d);
    await sendMessage(chatId, "📈 سود سفر برای هر نفر را وارد کنید (۲٬۵۰۰٬۰۰۰ تا ۳٬۰۰۰٬۰۰۰ تومان):");
  } else {
    await saveSession(chatId, "MAN_AIR_PAYMENT", d);
    await sendMessage(chatId, "🏨 قیمت هتل هر بزرگسال / هر شب را وارد کنید:");
  }
}

async function finishAirCalc(
  chatId,
  data,
  paymentType,
  profitPerPerson
) {
  const d = data || {};

  const result =
    PRICING.calculateManualTour({
      ...d,
      type: "AIR",
      allowNarvanOverLimit: narvanOverLimitEnabledCache,
      paymentType,
      manualProfit: profitPerPerson,
      childPercent: 100,
      childHotelPercent: 50
    });

  if (d.requestCode) {
    await pool.query(
      `UPDATE requests
       SET payload = payload || $2::jsonb,
           updated_at = NOW()
       WHERE request_code=$1`,
      [
        d.requestCode,
        JSON.stringify({
          calculation: result,
          totalCost: result.finalPrice,
          calculatedAt: new Date().toISOString()
        })
      ]
    );
  }

  // نگه داشتن ورودی‌های اصلی باعث می‌شود با فعال‌کردن مجوز وام بالای ۱۰۰ میلیون،
  // محاسبه قبلی مدیر فوراً و بدون ورود دوباره اطلاعات قابل به‌روزرسانی باشد.
  await saveSession(
    chatId,
    "ADMIN_CALC",
    {
      ...d,
      type: "AIR",
      paymentType,
      manualProfit: profitPerPerson,
      calculation: result
    }
  );

  let out =
    PRICING.formatManualCalculation(result);

  if (d.requestCode) {
    out += `\n\n🆔 درخواست: ${d.requestCode}\n👤 متقاضی: ${d.applicantName || ""}\n📱 تلفن: ${d.phone || ""}`;
  }

  await sendMessage(
    chatId,
    out,
    managerCalcMenu(
      Boolean(d.requestCode),
      d.requestCode || ""
    )
  );
}

async function manualText(
  chatId,
  text,
  s
) {
  const d =
    s.data || {};

  const v =
    Number(
      en(text).replace(
        /\D/g,
        ""
      )
    );

  /*
   * =======================================================
   * محاسبه اختصاصی تور هوایی
   * قیمت پرواز بزرگسال و کودک جداگانه دستی وارد می‌شود.
   * =======================================================
   */

  if (d.type === "AIR" && s.state === "MAN_ADULTS" && d.requestCode) {
    await saveSession(chatId, "MAN_INFANTS", d);
    await sendMessage(chatId, `✈️ محاسبه تور هوایی\n\n🆔 درخواست: ${d.requestCode}\n👨 بزرگسال: ${d.adults} نفر\n🌙 تعداد شب: ${d.nights}\n\n👶 تعداد نوزاد ۱۰ روزه تا زیر ۲ سال را وارد کنید:`);
    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_AIR_TICKET_ADULT_OUT") {
    if (v <= 0) {
      await sendMessage(chatId, "❌ مبلغ بلیت رفت بزرگسال صحیح نیست.");
      return true;
    }
    await saveSession(chatId, "MAN_AIR_TICKET_ADULT_BACK", {...d, ticketAdultOutbound: v});
    await sendMessage(chatId, "✈️ مبلغ بلیت برگشت هر بزرگسال را وارد کنید:");
    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_AIR_TICKET_ADULT_BACK") {
    if (v <= 0) {
      await sendMessage(chatId, "❌ مبلغ بلیت برگشت بزرگسال صحیح نیست.");
      return true;
    }
    const next = {...d, ticketAdultReturn: v};
    if (Number(d.infants || 0) > 0) {
      await saveSession(chatId, "MAN_AIR_TICKET_INFANT_OUT", next);
      await sendMessage(chatId, "👶 مبلغ بلیت رفت هر نوزاد زیر ۲ سال را وارد کنید:");
    } else if (Number(d.children || 0) > 0) {
      await saveSession(chatId, "MAN_AIR_TICKET_CHILD_OUT", {...next, ticketInfantOutbound: 0, ticketInfantReturn: 0});
      await sendMessage(chatId, "👧 مبلغ بلیت رفت هر کودک ۲ تا کمتر از ۱۲ سال را وارد کنید:");
    } else {
      await continueAirCampaignPricing(chatId, {...next, ticketChildOutbound: 0, ticketChildReturn: 0, ticketInfantOutbound: 0, ticketInfantReturn: 0});
    }
    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_AIR_TICKET_INFANT_OUT") {
    if (v < 0) { await sendMessage(chatId, "❌ مبلغ بلیت رفت نوزاد صحیح نیست."); return true; }
    await saveSession(chatId, "MAN_AIR_TICKET_INFANT_BACK", { ...d, ticketInfantOutbound: v });
    await sendMessage(chatId, "👶 مبلغ بلیت برگشت هر نوزاد زیر ۲ سال را وارد کنید:"); return true;
  }
  if (d.type === "AIR" && s.state === "MAN_AIR_TICKET_INFANT_BACK") {
    if (v < 0) { await sendMessage(chatId, "❌ مبلغ بلیت برگشت نوزاد صحیح نیست."); return true; }
    const next = { ...d, ticketInfantReturn: v };
    if (Number(d.children || 0) > 0) {
      await saveSession(chatId, "MAN_AIR_TICKET_CHILD_OUT", next);
      await sendMessage(chatId, "👧 مبلغ بلیت رفت هر کودک ۲ تا کمتر از ۱۲ سال را وارد کنید:");
    } else {
      await continueAirCampaignPricing(chatId, { ...next, ticketChildOutbound: 0, ticketChildReturn: 0 });
    }
    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_AIR_TICKET_CHILD_OUT") {
    if (v < 0) {
      await sendMessage(chatId, "❌ مبلغ بلیت رفت کودک صحیح نیست.");
      return true;
    }
    await saveSession(chatId, "MAN_AIR_TICKET_CHILD_BACK", {...d, ticketChildOutbound: v});
    await sendMessage(chatId, "👧 مبلغ بلیت برگشت هر کودک ۲ تا کمتر از ۱۲ سال را وارد کنید:");
    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_AIR_TICKET_CHILD_BACK") {
    if (v < 0) {
      await sendMessage(chatId, "❌ مبلغ بلیت برگشت کودک صحیح نیست.");
      return true;
    }
    await continueAirCampaignPricing(chatId, {...d, ticketChildReturn: v});
    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_AIR_CAMPAIGN_PROFIT") {
    if (v < 2500000 || v > 3000000) { await sendMessage(chatId, "❌ سود باید بین ۲٬۵۰۰٬۰۰۰ تا ۳٬۰۰۰٬۰۰۰ تومان باشد."); return true; }
    await finishAirCalc(chatId, d, d.paymentType === "snappay" ? "snappay" : "cash", v);
    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_AIR_PAYMENT") {
    if (v <= 0) {
      await sendMessage(chatId, "❌ قیمت هتل صحیح نیست.");
      return true;
    }
    const nextData = {...d, hotelAdult: v};

    if (d.requestCode) {
      await saveSession(chatId, "MAN_AIR_CAMPAIGN_PROFIT", nextData);
      await sendMessage(chatId, "📈 سود سفر برای هر نفر را وارد کنید (۲٬۵۰۰٬۰۰۰ تا ۳٬۰۰۰٬۰۰۰ تومان):");
    } else {
      await saveSession(chatId, "MAN_AIR_PAYMENT_SELECT", nextData);
      await sendMessage(chatId, "💳 نوع پرداخت را انتخاب کنید:", {
        inline_keyboard: [
          [{text: "💵 نقدی", callback_data: "AIR_PAYMENT_CASH"}],
          [{text: "🌳 وام طرح نارون", callback_data: "AIR_PAYMENT_LOAN"}],
          [{text: "🔙 خروج", callback_data: "ADMIN_CALC_EXIT"}]
        ]
      });
    }
    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_AIR_LOAN_PROFIT") {
    if (v !== 5000000) {
      await sendMessage(chatId, "❌ سود طرح نارون ثابت است: ۵٬۰۰۰٬۰۰۰ تومان برای هر نفر. همین عدد را وارد کنید.");
      return true;
    }
    await finishAirCalc(chatId, d, "loan", v);
    return true;
  }

  if (
    s.state ===
    "MAN_ADULTS"
  ) {
    if (v <= 0) {
      await sendMessage(
        chatId,
        "❌ تعداد بزرگسال صحیح نیست."
      );
      return true;
    }

    if (d.type === "AIR") {
      await saveSession(chatId, "MAN_INFANTS", { ...d, adults: v });
      await sendMessage(chatId, "👶 تعداد نوزاد ۱۰ روزه تا زیر ۲ سال را وارد کنید:");
    } else {
      await saveSession(chatId, "MAN_CHILDREN", { ...d, adults: v });
      await sendMessage(chatId, "👶 تعداد کودک را وارد کنید:");
    }

    return true;
  }

  if (d.type === "AIR" && s.state === "MAN_INFANTS") {
    if (v < 0) { await sendMessage(chatId, "❌ تعداد نوزاد صحیح نیست."); return true; }
    await saveSession(chatId, "MAN_CHILD_2_3", { ...d, infants: v });
    await sendMessage(chatId, "👧 تعداد کودک ۲ تا زیر ۳ سال را وارد کنید:"); return true;
  }
  if (d.type === "AIR" && s.state === "MAN_CHILD_2_3") {
    if (v < 0) { await sendMessage(chatId, "❌ تعداد کودک صحیح نیست."); return true; }
    await saveSession(chatId, "MAN_CHILD_3_5", { ...d, child2to3: v });
    await sendMessage(chatId, "👧 تعداد کودک ۳ تا زیر ۵ سال را وارد کنید:"); return true;
  }
  if (d.type === "AIR" && s.state === "MAN_CHILD_3_5") {
    if (v < 0) { await sendMessage(chatId, "❌ تعداد کودک صحیح نیست."); return true; }
    await saveSession(chatId, "MAN_CHILD_5_12", { ...d, child3to5: v });
    await sendMessage(chatId, "👦 تعداد کودک ۵ تا کمتر از ۱۲ سال را وارد کنید:"); return true;
  }
  if (d.type === "AIR" && s.state === "MAN_CHILD_5_12") {
    if (v < 0) { await sendMessage(chatId, "❌ تعداد کودک صحیح نیست."); return true; }
    const children = Number(d.child2to3 || 0) + Number(d.child3to5 || 0) + v;
    await saveSession(chatId, "MAN_NIGHTS", { ...d, child5to12: v, children });
    await sendMessage(chatId, "🌙 تعداد شب اقامت را وارد کنید:"); return true;
  }

  if (
    s.state ===
    "MAN_CHILDREN"
  ) {
    if (v < 0) {
      await sendMessage(
        chatId,
        "❌ تعداد کودک صحیح نیست."
      );
      return true;
    }

    await saveSession(
      chatId,
      "MAN_NIGHTS",
      {
        ...d,
        children: v
      }
    );

    await sendMessage(
      chatId,
      "🌙 تعداد شب را وارد کنید:"
    );

    return true;
  }

  if (
    s.state ===
    "MAN_NIGHTS"
  ) {
    if (v <= 0) {
      await sendMessage(
        chatId,
        "❌ تعداد شب صحیح نیست."
      );
      return true;
    }

    const nextState =
      d.type === "AIR"
        ? "MAN_AIR_TICKET_ADULT_OUT"
        : d.type === "BUS"
          ? "MAN_BUS_HOTEL"
          : "MAN_TICKET";

    await saveSession(
      chatId,
      nextState,
      {
        ...d,
        nights: v
      }
    );

    await sendMessage(
      chatId,
      d.type === "AIR"
        ? "✈️ مبلغ بلیت رفت هر بزرگسال را وارد کنید:"
        : d.type === "BUS"
          ? "🏨 قیمت هتل هر بزرگسال / هر شب را وارد کنید:"
          : "🎫 هزینه بلیت/سفر هر بزرگسال را وارد کنید:"
    );

    return true;
  }

  /* درخواست ثبت‌شده مشتری: ورود مبلغ واقعی بلیت، بدون ورود مجدد هزینه هتل */
  if (d.type === "BUS" && s.state === "MAN_BUS_TICKET") {
    if (v <= 0) { await sendMessage(chatId, "❌ مبلغ بلیت رفت و برگشت صحیح نیست."); return true; }
    const nextData = { ...d, ticketAdult: v, busTicketRoundTrip: v, childPercent: 100, childHotelPercent: 50 };
    await saveSession(chatId, "MAN_BUS_PROFIT", nextData);
    await sendMessage(chatId, "📈 سود سفر برای هر نفر را وارد کنید (۲٬۵۰۰٬۰۰۰ تا ۳٬۰۰۰٬۰۰۰ تومان):");
    return true;
  }

  /* محاسبه اتوبوسی: هتل */
  if (d.type === "BUS" && s.state === "MAN_BUS_HOTEL") {
    if (v <= 0) {
      await sendMessage(chatId, "❌ قیمت هتل صحیح نیست.");
      return true;
    }

    const nextData = {
      ...d,
      hotelAdult: v,
      ticketAdult: 4000000,
      childPercent: 100,
      childHotelPercent: 50
    };

    // اگر درخواست از طرف مشتری ثبت شده باشد، نوع پرداخت از خود درخواست می‌آید.
    if (d.requestCode) {
      if (d.paymentType === "loan") {
        await saveSession(chatId, "MAN_BUS_LOAN_PROFIT", nextData);
        await sendMessage(
          chatId,
          "💎 سود طرح نارون برای هر نفر ۵٬۰۰۰٬۰۰۰ تومان است. لطفاً عدد ۵۰۰۰۰۰۰ را وارد کنید:"
        );
      } else {
        await saveSession(chatId, "MAN_BUS_PROFIT", nextData);
        await sendMessage(
          chatId,
          "💵 سود هر نفر برای محاسبه نقدی را وارد کنید:"
        );
      }
    } else {
      await saveSession(chatId, "MAN_BUS_PAYMENT_SELECT", nextData);
      await sendMessage(chatId, "💳 نوع پرداخت را انتخاب کنید:", {
        inline_keyboard: [
          [{text: "💵 نقدی", callback_data: "BUS_PAYMENT_CASH"}],
          [{text: "🌳 وام طرح نارون", callback_data: "BUS_PAYMENT_LOAN"}],
          [{text: "🔙 خروج", callback_data: "ADMIN_CALC_EXIT"}]
        ]
      });
    }
    return true;
  }

  /* محاسبه اتوبوسی: سود نقدی */
  if (d.type === "BUS" && s.state === "MAN_BUS_PROFIT") {
    if (d.requestCode && (v < 2500000 || v > 3000000)) {
      await sendMessage(chatId, "❌ سود باید بین ۲٬۵۰۰٬۰۰۰ تا ۳٬۰۰۰٬۰۰۰ تومان باشد.");
      return true;
    }
    if (!d.requestCode && v < 0) {
      await sendMessage(chatId, "❌ سود صحیح نیست.");
      return true;
    }

    const r = PRICING.calculateManualTour({
      ...d,
      ticketAdult: d.requestCode ? Number(d.ticketAdult || 0) : 4000000,
      childPercent: 100,
      childHotelPercent: 50,
      allowNarvanOverLimit: narvanOverLimitEnabledCache,
      manualProfit: v,
      paymentType: d.requestCode && d.paymentType === "snappay" ? "snappay" : "cash"
    });

    if (d.requestCode) {
      await pool.query(
        `UPDATE requests
         SET payload = payload || $2::jsonb,
             updated_at = NOW()
         WHERE request_code=$1`,
        [
          d.requestCode,
          JSON.stringify({
            calculation: r,
            totalCost: Number(r.finalPrice ?? r.finalCost ?? r.totalCost ?? 0),
            calculatedAt: new Date().toISOString()
          })
        ]
      );
    }

    await saveSession(chatId, "ADMIN_CALC", {
      ...d,
      calculation: r
    });

    await sendMessage(
      chatId,
      `🚌 نتیجه محاسبه تور اتوبوسی\n💳 نوع پرداخت: ${r.paymentType === "snappay" ? "اسنپ‌پی (۱۵٪ افزوده)" : "نقدی"}\n\n` + PRICING.formatManualCalculation(r),
      managerCalcMenu(true, d.requestCode || "")
    );
    return true;
  }

  /* محاسبه اتوبوسی: سود طرح نارون */
  if (d.type === "BUS" && s.state === "MAN_BUS_LOAN_PROFIT") {
    if (v !== 5000000) {
      await sendMessage(chatId, "❌ سود طرح نارون ثابت است: ۵٬۰۰۰٬۰۰۰ تومان برای هر نفر. همین عدد را وارد کنید.");
      return true;
    }

    const r = PRICING.calculateManualTour({
      ...d,
      ticketAdult: 4000000,
      childPercent: 100,
      childHotelPercent: 50,
      allowNarvanOverLimit: narvanOverLimitEnabledCache,
      manualProfit: v,
      paymentType: "loan"
    });

    if (d.requestCode) {
      await pool.query(
        `UPDATE requests
         SET payload = payload || $2::jsonb,
             updated_at = NOW()
         WHERE request_code=$1`,
        [
          d.requestCode,
          JSON.stringify({
            calculation: r,
            totalCost: Number(r.finalPrice ?? r.finalCost ?? r.totalCost ?? 0),
            calculatedAt: new Date().toISOString()
          })
        ]
      );
    }

    await saveSession(chatId, "ADMIN_CALC", {
      ...d,
      paymentType: "loan",
      calculation: r
    });

    await sendMessage(
      chatId,
      "🚌 نتیجه محاسبه تور اتوبوسی\n🌳 نوع پرداخت: وام طرح نارون\n\n" + PRICING.formatManualCalculation(r),
      managerCalcMenu(true, d.requestCode || "")
    );
    return true;
  }

  if (
    s.state ===
    "MAN_TICKET"
  ) {
    if (v < 0) {
      await sendMessage(
        chatId,
        "❌ مبلغ صحیح نیست."
      );
      return true;
    }

    await saveSession(
      chatId,
      "MAN_HOTEL",
      {
        ...d,
        ticketAdult: v
      }
    );

    await sendMessage(
      chatId,
      "🏨 قیمت هتل هر بزرگسال/شب را وارد کنید:"
    );

    return true;
  }

  if (
    s.state ===
    "MAN_HOTEL"
  ) {
    if (v < 0) {
      await sendMessage(
        chatId,
        "❌ مبلغ صحیح نیست."
      );
      return true;
    }

    await saveSession(
      chatId,
      "MAN_PROFIT",
      {
        ...d,
        hotelAdult: v
      }
    );

    await sendMessage(
      chatId,
      "📈 سود هر نفر را وارد کنید:"
    );

    return true;
  }

  if (
    s.state ===
    "MAN_PROFIT"
  ) {
    if (v < 0) {
      await sendMessage(
        chatId,
        "❌ سود صحیح نیست."
      );
      return true;
    }

    const r =
      PRICING.calculateManualTour({
        ...d,
        allowNarvanOverLimit: narvanOverLimitEnabledCache,
        manualProfit: v,
        paymentType:
          "cash"
      });

    await saveSession(
      chatId,
      "ADMIN_CALC",
      {}
    );

    await sendMessage(
      chatId,
      PRICING.formatManualCalculation(
        r
      ),
      managerCalcMenu()
    );

    return true;
  }

  return false;
}

/*
 * =========================================================
 * محاسبه فقط هتل
 * =========================================================
 */

async function startHotelCalc(
  chatId,
  prefill = {}
) {
  await saveSession(
    chatId,
    "HOTEL_CALC_PRICE",
    prefill
  );

  const nights = Number(prefill.nights || 0);
  const adults = Number(prefill.adults || 0);

  if (Number(prefill.hotelPricePerPersonPerNight || 0) > 0) {
    await hotelCalcText(chatId, String(prefill.hotelPricePerPersonPerNight), {
      state: "HOTEL_CALC_PRICE",
      data: prefill
    });
    return;
  }

  const children =
    Number(prefill.children || 0);

  await sendMessage(
    chatId,
    `🏨 محاسبه رزرو فقط هتل

🆔 درخواست: ${
      prefill.requestCode ||
      "محاسبه دستی"
    }

👨 بزرگسال: ${adults}
👶 کودک: ${children}
🌙 تعداد شب: ${nights}

💰 قیمت هتل هر نفر / هر شب را وارد کنید:
مثال: ۱۴۵۰۰۰۰`
  );
}

async function hotelCalcText(
  chatId,
  text,
  session
) {
  const d =
    session.data || {};

  if (
    session.state !==
    "HOTEL_CALC_PRICE"
  ) {
    return false;
  }

  const price =
    Number(
      en(text).replace(
        /\D/g,
        ""
      )
    );

  if (price <= 0) {
    await sendMessage(
      chatId,
      "❌ قیمت هتل صحیح نیست."
    );
    return true;
  }

  const adults = Number(d.adults || 0);
  const infants = Number(d.infants || 0);
  const child2to3 = Number(d.child2to3 || 0);
  const child3to5 = Number(d.child3to5 || 0);
  const child5to12 = Number(d.child5to12 || 0);
  const children = Number(d.children ?? (child2to3 + child3to5 + child5to12));
  const nights = Number(d.nights || 0);

  // هتل: زیر ۳ سال رایگان؛ ۳ تا کمتر از ۵ سال نیم‌بها؛ ۵ سال به بالا کامل.
  const adultHotel = adults * price * nights;
  const childHotelFree = (infants + child2to3) * 0;
  const childHotelHalf = child3to5 * price * nights * 0.5;
  const childHotelFull = child5to12 * price * nights;
  // سازگاری با درخواست‌های قدیمی که سن کودک در payload ذخیره نشده است.
  const knownAgeGroups = [d.child2to3, d.child3to5, d.child5to12].some(x => x !== undefined);
  const legacyChildHotel = knownAgeGroups ? 0 : children * price * nights * 0.5;
  const childHotel = childHotelFree + childHotelHalf + childHotelFull + legacyChildHotel;
  const baseCost = Math.round(adultHotel + childHotel);
  const paymentType = String(d.paymentType || "cash").toLowerCase();
  const hotelPayingPersonEquivalents = adults + child5to12 + child3to5 * 0.5 + (knownAgeGroups ? 0 : children * 0.5);
  const hotelProfit = paymentType === "loan"
    ? hotelPayingPersonEquivalents * nights * 600000
    : 0;
  const finalCost = paymentType === "loan"
    ? PRICING.roundCustomerAmount(baseCost + hotelProfit)
    : baseCost;
  let loanAmount = 0;
  let customerCash = finalCost;
  let loanEligible = true;
  let loanIneligibleReason = "";
  if (paymentType === "loan") {
    try {
      loanAmount = Math.min(finalCost, PRICING.getNarvanLoanAmount(finalCost, narvanOverLimitEnabledCache));
      customerCash = Math.max(0, finalCost - loanAmount);
    } catch (e) {
      loanEligible = false;
      loanIneligibleReason = e.message || "هزینه هتل مشمول وام طرح نارون نیست.";
    }
  }

  const result = {
    type: "HOTEL", hotelPricePerPersonPerNight: price, adults, infants, child2to3, child3to5, child5to12, children, nights,
    adultHotel, childHotel, childHotelFree, childHotelHalf, childHotelFull, baseCost, hotelProfit, finalCost, totalCost: finalCost,
    paymentType, loanAmount, customerCash, loanEligible, loanIneligibleReason,
    hotelPayingPersonEquivalents
  };

  /*
   * ذخیره محاسبه داخل درخواست
   */
  if (d.requestCode) {
    await pool.query(
      `UPDATE requests
       SET payload = payload || $2::jsonb,
           updated_at = NOW()
       WHERE request_code=$1`,
      [
        d.requestCode,
        JSON.stringify({
          calculation:
            result,

          totalCost:
            finalCost,

          calculatedAt:
            new Date().toISOString()
        })
      ]
    );
  }

  /*
   * نگه داشتن session مدیر
   */
  await saveSession(
    chatId,
    "ADMIN_CALC",
    {
      ...d,
      calculation:
        result
    }
  );

  let out =
    `🏨 محاسبه رزرو فقط هتل
━━━━━━━━━━━━━━━━━━
👨 بزرگسال: ${adults}
👶 نوزاد: ${infants}
👧 کودک زیر ۳ سال: ${child2to3}
👧 کودک ۳ تا کمتر از ۵ سال: ${child3to5}
👦 کودک ۵ تا کمتر از ۱۲ سال: ${child5to12}
🌙 تعداد شب: ${nights}

💰 قیمت هتل هر نفر / هر شب:
${money(price)} تومان

👨 هزینه بزرگسال:
${money(adultHotel)} تومان

👶 هزینه کودک:
${money(childHotel)} تومان

━━━━━━━━━━━━━━━━━━
💰 مبلغ نهایی:
${money(finalCost)} تومان
`;

  if (d.paymentType === "loan") {
    out += `
🌳 طرح نارون برای رزرو هتل

🏨 سود هتل طرح نارون: ${money(result.hotelProfit)} تومان
`;
    if (result.loanEligible) {
      const terms = PRICING.getNarvanRepayment(result.loanAmount);
      out += `🌳 مبلغ وام: ${money(result.loanAmount)} تومان\n💵 پرداخت نقدی مشتری: ${money(result.customerCash)} تومان\n📈 سود ۴٪ کل دوره: ${money(terms.interest)} تومان\n💳 مجموع بازپرداخت وام: ${money(terms.repaymentTotal)} تومان\n📅 قسط ماهانه تقریبی در ۱۸ ماه: ${money(terms.monthlyInstallment)} تومان\n`;
    } else {
      out += `⚠️ ${result.loanIneligibleReason}\n💵 پرداخت نقدی کل: ${money(result.finalCost)} تومان\n`;
    }
  }

  if (d.requestCode) {
    out += `
━━━━━━━━━━━━━━━━━━
🆔 درخواست: ${
      d.requestCode
    }
👤 متقاضی: ${
      d.applicantName || ""
    }
📱 تلفن: ${
      d.phone || ""
    }`;
  }

  await sendMessage(
    chatId,
    out,
    managerCalcMenu(
      Boolean(d.requestCode),
      d.requestCode || ""
    )
  );

  return true;
}

/*
 * =========================================================
 * پردازش پیام
 * =========================================================
 */

async function handleMessage(
  message
) {
  // پیام‌های کانال/ارسال‌شده به نام کانال نباید وارد منطق منوی ربات شوند.
  if (message?.chat?.type === "channel" || message?.sender_chat?.type === "channel" || message?.from?.is_bot) return;

  const chatId =
    getChatId(message);

  if (!chatId) return;

  const incomingText = String(message.text || "").trim();
  if (FoodModule.isEnabled()) {
    const resetBothSessions = async () => {
      await clearSession(chatId);
      await FoodModule.resetSession(chatId).catch(error => {
        console.warn("Could not reset Maman Hosna session:", error.message);
      });
    };

    if (incomingText === "/start" || incomingText === "🏠 انتخاب کسب‌وکار") {
      await resetBothSessions();
      if (isAdmin(chatId)) {
        await sendMessage(
          chatId,
          "سلام 🌿\nلطفاً پنل مدیریتی موردنظر را انتخاب کنید:",
          { keyboard: [[{ text: "🧮 مدیریت سفر" }, { text: "🍲 مدیریت غذا" }]], resize_keyboard: true, is_persistent: true }
        );
      } else {
        await sendMessage(
          chatId,
          "🌟 به ربات خدمات و سفارشات خوش آمدید!\n\n🎉 کمپین آفری دی‌ماه ۱۴۰۵ فعال است.\n\n✈️ سفر مشهد توس: تورهای هوایی، ریلی و اتوبوسی و خدمات گردشگری مشهد مقدس.\n\n🍲 غذای خانگی مامان حسنا: سفارش غذاهای خانگی با طعم اصیل ایرانی، ویژه شهر بوشهر و همراه با امکان ارسال.\n\n👇 مجموعه موردنظر را انتخاب کنید تا پوستر، توضیحات و خدمات آن را ببینید. ❤️",
          FoodModule.businessKeyboard()
        );
      }
      return;
    }

    if ((isAdmin(chatId) && incomingText === "🧮 مدیریت سفر") ||
        (!isAdmin(chatId) && incomingText === "🚌 سفر مشهد توس")) {
      await resetBothSessions();
      await saveSession(chatId, "MAIN", {});
      if (isAdmin(chatId)) {
        await sendMessage(
          chatId,
          "🧮 پنل مدیریت سفر مشهد توس\nاز دکمه‌های مدیریتی زیر برای محاسبات، تنظیم طرح‌ها و بررسی درخواست‌ها استفاده کنید.",
          mainKeyboard()
        );
      } else {
        await sendPhoto(
          chatId,
          BUSINESS_POSTERS.travel,
          "✈️ سفر مشهد توس\n\nسفر زیارتی به مشهد مقدس با تورهای هوایی، ریلی و اتوبوسی و خدمات گردشگری.\n\n🌟 سفر هوشمندانه به مشهد مقدس؛ شهر بهشت",
          mainKeyboard()
        );
      }
      if (isAdmin(chatId)) {
        await sendMessage(chatId, "⚙️ ابزارهای مدیریت سفر", managerCalcMenu());
      }
      return;
    }

    if ((!isAdmin(chatId) && incomingText === "🍲 غذای خانگی مامان حسنا") ||
        (isAdmin(chatId) && incomingText === "🍲 مدیریت غذا")) {
      await clearSession(chatId);
      if (!isAdmin(chatId)) await FoodModule.resetSession(chatId).catch(() => {});
      if (await FoodModule.handleMessage(message)) return;
    }

    if (await FoodModule.handleMessage(message)) return;
  } else if (incomingText === "🍲 غذای خانگی مامان حسنا" || incomingText === "🍲 مدیریت غذا") {
    await sendMessage(chatId, "⚠️ بخش غذای خانگی در حال حاضر به پایگاه داده متصل نیست. لطفاً بعداً دوباره امتحان کنید.");
    return;
  }

  let session =
    await getSession(chatId);

  // پاسخ کمپین آفری دی‌ماه با ارسال عدد ۱۰ از سوی مشتری
  // فقط در صفحه اصلی اجرا می‌شود تا ورودی‌های فرم‌های در حال انجام مختل نشوند.
  const campaignCode = incomingText
    .replace(/[۰-۹]/g, digit => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, digit => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/\s+/g, "");
  if (campaignCode === "10" &&
      (!session || session.state === "MAIN" || session.state === "TOUR_MENU")) {
    await sendMessage(
      chatId,
      "🎉 کمپین ویژه آفری دی‌ماه ۱۴۰۵ شهر بهشت\n\n" +
      "اگر در دی‌ماه قصد سفر به مشهد مقدس را دارید، می‌توانید هتل خود را با قیمت ویژه کمپین رزرو کنید.\n\n" +
      "🏨 قیمت هر نفر، هر شب (تومان):\n" +
      "۱) هتل دره‌الرضا: ۱٬۱۴۰٬۰۰۰\n" +
      "۲) هتل باقرالعلوم: ۱٬۳۰۰٬۰۰۰\n" +
      "۳) هتل قصر نیلی: ۲٬۱۴۰٬۰۰۰\n" +
      "۴) هتل VIP آیت‌الله خامنه‌ای: ۲٬۰۹۰٬۰۰۰\n\n" +
      "📅 این قیمت‌ها ویژه رزرو از ۲۵ تا ۲۷ آذر ۱۴۰۵ هستند.\n" +
      "⚠️ تاریخ‌های ۱ تا ۴ دی و ۱۵ تا ۱۸ دی ایام پیک هستند و ۱۰۰ هزار تومان به قیمت فروش هر نفر اضافه می‌شود.\n\n" +
      "🚆 تور ریلی و ✈️ تور هوایی نیز قابل بررسی و رزرو هستند.\n\n" +
      "برای شروع، یکی از هتل‌های کمپین را انتخاب کنید یا تاریخ سفر، تعداد مسافران و نوع وسیله نقلیه را برای مشاوره بفرستید.\n\n" +
      "❤️ شهر بهشت؛ سفر هوشمندانه به مشهد مقدس",
      Campaign.hotelKeyboard()
    );
    return;
  }

  /*
   * فایل و تصویر
   */
  if (
    await handleMedia(
      message,
      session
    )
  ) {
    return;
  }

  const text =
    String(
      message.text || ""
    ).trim();

  // اگر مشتری شماره تماس را با کارت مخاطب بله بفرستد، فرم هم ادامه پیدا کند.
  if (session?.state === "TOUR_PHONE" && message?.contact?.phone_number) {
    const p = normalizePhone(message.contact.phone_number);
    const d = session.data || {};
    if (!validPhone(p)) {
      await sendMessage(chatId, "❌ شماره تماس معتبر نیست. شماره را به شکل ۰۹۱۲۳۴۵۶۷۸۹ وارد کنید.", backKeyboard());
    } else {
      await askProfileConsent(chatId, { ...d, phone: p });
    }
    return;
  }

  /*
   * /start
   */
  if (text === "/start") {
    await clearSession(
      chatId
    );

    await saveSession(
      chatId,
      "MAIN",
      {}
    );

    await sendMessage(
      chatId,
      "🌿 السلام علیک یا علی‌بن‌موسی‌الرضا (ع) 🌿\n\nبه ربات رسمی سفر مشهد توس خوش آمدید.\n\n🕌 همراه شما برای برنامه‌ریزی سفر زیارتی به مشهد مقدس\n\nاز منوی زیر می‌توانید خدمات موردنظر را انتخاب کنید:\n🏨 رزرو هتل و اقامت\n🚌 تورهای هوایی، ریلی و اتوبوسی\n🌳 آشنایی با طرح نارون شهر بهشت\n🧳 سایر خدمات گردشگری\n\n📞 برای راهنمایی بیشتر، از بخش «تماس با ما» استفاده کنید.\n\n✨ شهر بهشت؛ سفر هوشمندانه به مشهد مقدس",
      mainKeyboard()
    );

    return;
  }

  /*
   * تورهای مشهد
   */
  if (text === "🚌 تورهای مشهد" || text === "🌟 کمپین آف دی‌ماه") {
    await saveSession(
      chatId,
      "TOUR_MENU",
      {}
    );

    await sendMessage(
      chatId,
      "🌟 کمپین آف دی‌ماه ۱۴۰۵\n\nیکی از روش‌های سفر را انتخاب کنید:",
      tourMenu()
    );

    return;
  }

  /*
   * رزرو هتل قدیمی
   */
  if (
    text ===
    "🏨 رزرو هتل"
  ) {
    await sendMessage(
      chatId,
      "🏨 برای رزرو هتل، از مسیر «🚌 تورهای مشهد» گزینه «🏨 فقط هتل» را انتخاب کنید.",
      mainKeyboard()
    );

    return;
  }

  /*
   * ثبت بازخورد به درخواست مشتری
   */
  if (text === "⭐ ثبت بازخورد") {
    const eligible = await pool.query(
      `SELECT request_code, user_id, applicant_name, payment_type, payload, status, updated_at
       FROM requests
       WHERE user_id=$1
         AND status IN ('approved','receipt_received','passenger_received','completed','confirmed','paid')
         AND COALESCE(payload->>'returnDate', payload->>'return_date', payload->>'checkoutDate') IS NOT NULL
         AND COALESCE(payload->>'feedbackCompleted','false') <> 'true'
       ORDER BY updated_at DESC NULLS LAST
       LIMIT 100`,
      [String(chatId)]
    );

    const todayDay = jalaliToDay(todayJalali());
    let selected = null;
    for (const req of eligible.rows) {
      const payload = req.payload || {};
      try {
        const returnDate = normalizeDate(payload.returnDate || payload.return_date || payload.checkoutDate);
        if (returnDate && jalaliToDay(returnDate) < todayDay) {
          selected = req;
          break;
        }
      } catch (_) {
        // تاریخ نامعتبر را رد می‌کنیم و درخواست بعدی را بررسی می‌کنیم.
      }
    }

    if (!selected) {
      await sendMessage(
        chatId,
        "🌷 در حال حاضر درخواستِ واجد شرایطی برای ثبت بازخورد پیدا نشد. پس از پایان سفر می‌توانید از همین دکمه نظر خود را ثبت کنید. اگر قبلاً بازخوردتان را فرستاده‌اید، از شما سپاسگزاریم. 🙏",
        mainKeyboard()
      );
      return;
    }

    try {
      await startFeedback(selected);
      await pool.query(
        `UPDATE requests SET payload=payload || $2::jsonb, updated_at=NOW() WHERE request_code=$1`,
        [selected.request_code, JSON.stringify({ feedbackInvited: true, feedbackDeliveryUnavailable: false })]
      );
    } catch (e) {
      console.error("❌ Manual feedback start error:", selected.request_code, e.message);
      await sendMessage(chatId, "⚠️ شروع ثبت بازخورد فعلاً ممکن نشد. لطفاً کمی بعد دوباره تلاش کنید.", mainKeyboard());
    }
    return;
  }

  /*
   * پیگیری درخواست مشتری
   */
  if (text === "📋 پیگیری درخواست") {
    await saveSession(chatId, "TRACK_REQUEST_CODE", {});
    await sendMessage(
      chatId,
      `📋 پیگیری درخواست

لطفاً کد درخواست خود را وارد کنید.

مثال: SMT-123456

🔒 فقط وضعیت درخواست‌های ثبت‌شده با حساب خودتان نمایش داده می‌شود.

برای لغو، /start را بفرستید.`,
      mainKeyboard()
    );
    return;
  }

  /*
   * طرح الماس
   */
  if (text === "💎 طرح الماس شهر بهشت" || text === "🌳 طرح نارون") {
    await sendMessage(chatId, "این طرح‌ها از گزینه‌های فعال ثبت سفارش خارج شده‌اند. برای رزرو از کمپین آف دی‌ماه استفاده کنید.", mainKeyboard());
    return;
  }

  /*
   * خدمات
   */
  if (
    text ===
    "🧳 خدمات گردشگری"
  ) {
    await sendMessage(
      chatId,
      "🧳 خدمات گردشگری\n\n✈️ تورهای هوایی\n🚆 تورهای ریلی\n🚌 تورهای اتوبوسی\n🚍 کاروان‌های زیارتی\n🏨 فقط هتل\n\n☎️ " +
        CONFIG.CONTACT.phone,
      mainKeyboard()
    );

    return;
  }

  /*
   * تماس
   */
  if (
    text ===
    "📞 تماس با ما"
  ) {
    await sendMessage(
      chatId,
      `📞 تماس با ما

👤 ${CONFIG.CONTACT.name}
☎️ ${CONFIG.CONTACT.phone}
${CONFIG.WEBSITE_URL}`,
      mainKeyboard()
    );

    return;
  }

  /*
   * کانال
   */
  if (
    text ===
    "📢 کانال"
  ) {
    await sendMessage(
      chatId,
      `📢 کانال سفر مشهد توس

${CONFIG.CHANNEL_URL}`,
      mainKeyboard()
    );

    return;
  }

  /*
   * محاسبات مدیر
   */
  if (
    text ===
      "🧮 محاسبات مدیر" &&
    isAdmin(chatId)
  ) {
    await saveSession(
      chatId,
      "ADMIN_CALC",
      {}
    );

    await sendMessage(
      chatId,
      "🧮 محاسبات مدیر\n\nنوع محاسبه را انتخاب کنید:",
      managerCalcMenu()
    );

    return;
  }

  /*
   * دستور محاسبات مدیر
   * /railcalc برای نمایش همه انواع محاسبه
   */
  if (
    text === "/railcalc" &&
    isAdmin(chatId)
  ) {
    await saveSession(
      chatId,
      "ADMIN_CALC",
      {}
    );

    await sendMessage(
      chatId,
      "🧮 محاسبات مدیر\n\nنوع محاسبه را انتخاب کنید:",
      managerCalcMenu()
    );

    return;
  }

  session =
    await getSession(chatId);

  /*
   * دریافت کد و نمایش وضعیت درخواست خود مشتری
   */
  if (session?.state === "TRACK_REQUEST_CODE" && text) {
    const code = text.trim().toUpperCase().replace(/\s+/g, "");
    if (code === "/START") {
      await clearSession(chatId);
      await sendMessage(chatId, "🏠 صفحه اصلی", mainKeyboard());
      return;
    }

    const tracked = await pool.query(
      `SELECT request_code, applicant_name, request_type, payment_type, status, payload, created_at, updated_at
       FROM requests
       WHERE request_code=$1 AND user_id=$2
       LIMIT 1`,
      [code, String(chatId)]
    );

    if (!tracked.rows.length) {
      await sendMessage(
        chatId,
        `❌ درخواستی با این کد برای حساب شما پیدا نشد.

کد را بررسی کنید و دوباره بفرستید، یا برای راهنمایی با مدیر تماس بگیرید.
📞 ۰۹۱۷۷۷۰۰۹۶۱

برای بازگشت به منوی اصلی /start را بفرستید.`
      );
      return;
    }

    const req = tracked.rows[0];
    const payload = req.payload || {};
    const statusLabels = {
      pending: "⏳ در انتظار بررسی و محاسبه مدیر",
      approved: "✅ درخواست تأیید شده؛ مراحل پرداخت را طبق پیام مدیر انجام دهید",
      receipt_received: "🧾 رسید پرداخت دریافت شده؛ در انتظار بررسی/ادامه مراحل",
      passenger_received: "👥 اطلاعات مسافران دریافت شده",
      rejected: "❌ درخواست رد شده؛ برای توضیحات با مدیر تماس بگیرید"
    };
    const statusText = statusLabels[req.status] || "🔄 در حال پیگیری توسط مجموعه";
    const type = payload.tourType || payload.type || req.request_type || "ثبت درخواست سفر";
    const payment = req.payment_type === "LOAN" || req.payment_type === "loan"
      ? "وام طرح نارون"
      : req.payment_type === "CASH" || req.payment_type === "cash"
      ? "نقدی"
      : "طبق توافق با مدیر";
    const dateText = req.created_at
      ? new Date(req.created_at).toLocaleDateString("fa-IR", { timeZone: "Asia/Tehran" })
      : "ثبت شده";

    await clearSession(chatId);
    await sendMessage(
      chatId,
      `📋 وضعیت درخواست شما

🆔 کد درخواست: ${req.request_code}
👤 نام متقاضی: ${req.applicant_name || "ثبت‌شده در فرم"}
🧳 نوع درخواست: ${type}
💳 روش پرداخت: ${payment}
📅 تاریخ ثبت: ${dateText}

📌 وضعیت فعلی:
${statusText}

☎️ برای راهنمایی بیشتر: ۰۹۱۷۷۷۰۰۹۶۱`,
      mainKeyboard()
    );
    return;
  }

  /*
   * بازخورد مشتری پس از سفر
   */
  if (session && text && (session.state === "FEEDBACK_TEXT" || session.state === "FEEDBACK_MEDIA")) {
    if (await handleFeedbackText(chatId, text, session)) return;
  }

  /*
   * انتخاب روش ارسال لیست مسافران
   */
  if (session?.state === "PASSENGER_METHOD" && text) {
    if (text === "🔙 بازگشت به منوی اصلی") {
      await clearSession(chatId);
      await sendMessage(chatId, "🏠 صفحه اصلی", mainKeyboard());
      return;
    }

    if (text === "✍️ ثبت مرحله‌ای مسافران") {
      await startPassengerStep(chatId, session);
      return;
    }

    if (text === "📋 ارسال متن چندنفره") {
      await saveSession(chatId, "PASSENGER_LIST", session.data || {});
      await sendMessage(
        chatId,
        `📋 لطفاً اطلاعات همه مسافران را در چند خط ارسال کنید.

برای هر همراه این سه مورد را بنویسید:
نام و نام خانوادگی | کد ملی | تاریخ تولد (سال/ماه/روز)

نمونه:
علی رضایی | ۱۲۳۴۵۶۷۸۹۰ | 1362/06/17
محمد احمدی | ۰۹۸۷۶۵۴۳۲۱ | ۱۳۷۰/۰۲/۱۰

تاریخ تولد باید به ترتیب سال/ماه/روز باشد؛ مانند 1362/06/17. اعداد فارسی و انگلیسی هر دو قابل قبول‌اند.`,
        passengerMethodKeyboard()
      );
      return;
    }

    if (text === "📷 ارسال عکس لیست") {
      await saveSession(chatId, "PASSENGER_LIST", session.data || {});
      await sendMessage(chatId, "📷 لطفاً عکس واضح لیست مسافران را همین‌جا ارسال کنید.", passengerMethodKeyboard());
      return;
    }

    if (text === "📎 ارسال فایل لیست") {
      await saveSession(chatId, "PASSENGER_LIST", session.data || {});
      await sendMessage(chatId, "📎 لطفاً فایل Excel یا PDF لیست مسافران را همین‌جا ارسال کنید.", passengerMethodKeyboard());
      return;
    }

    await sendMessage(chatId, "لطفاً یکی از روش‌های ارسال لیست را انتخاب کنید.", passengerMethodKeyboard());
    return;
  }

  /*
   * ثبت مرحله‌ای مسافران
   */
  if (session?.state === "PASSENGER_STEP" && text) {
    if (await handlePassengerStepText(chatId, text, session)) return;
  }

  /*
   * لیست مسافران
   */
  if (
    session?.state ===
      "PASSENGER_LIST" &&
    text
  ) {
    if (
      await handlePassengerText(
        chatId,
        text,
        session
      )
    ) {
      return;
    }
  }

  /*
   * محاسبات مدیر
   */
  if (
    session &&
    isAdmin(chatId)
  ) {
    /*
     * ریلی
     */
    if (
      await railText(
        chatId,
        text,
        session
      )
    ) {
      return;
    }

    /*
     * فقط هتل
     */
    if (
      await hotelCalcText(
        chatId,
        text,
        session
      )
    ) {
      return;
    }

    /*
     * دستی
     */
    if (
      await manualText(
        chatId,
        text,
        session
      )
    ) {
      return;
    }
  }

  /*
   * فرم مشتری
   */
  if (
    session &&
    text
  ) {
    if (
      await handleTourText(
        chatId,
        text,
        session
      )
    ) {
      return;
    }
  }

  await sendMessage(
    chatId,
    "لطفاً یکی از گزینه‌های منو را انتخاب کنید.",
    mainKeyboard()
  );
}

/*
 * =========================================================
 * Callback ها
 * =========================================================
 */

async function handleCallback(
  cb
) {
  const data =
    cb?.data || "";

  const chatId =
    String(
      cb?.message?.chat?.id || ""
    );

  if (!chatId) return;

  if (FoodModule.isEnabled() && await FoodModule.handleCallback(cb)) return;

  await answerCallback(
    cb.id
  );

  // ویرایش مستقیم تاریخ‌ها از پیام تأیید اولیه یا تأیید نهایی
  if (data === "TOUR_EDIT_DATE_IN" || data === "TOUR_EDIT_DATE_OUT") {
    const ss = await getSession(chatId);
    if (!ss?.data?.tourType) {
      await sendMessage(chatId, "❌ اطلاعات درخواست پیدا نشد. لطفاً فرم تور را از ابتدا شروع کنید.");
      return;
    }
    const d = { ...(ss.data || {}) };
    const now = todayJalali().split("/").map(Number);
    if (data === "TOUR_EDIT_DATE_IN") {
      d.dateEditMode = "IN";
      await showTourCalendar(chatId, "IN", now[0], now[1], d, cb?.message?.message_id || null);
    } else {
      d.dateEditMode = "OUT";
      await showTourCalendar(chatId, "OUT", now[0], now[1], d, cb?.message?.message_id || null);
    }
    return;
  }

  // تقویم شمسی فرم تور مشتری
  if (data === "TOUR_CAL_NOOP") return;
  if (data.startsWith("TOUR_CAL_NAV_")) {
    const parts = data.split("_"); // TOUR CAL NAV MODE YEAR MONTH DELTA
    const mode = parts[3];
    const year = Number(parts[4]);
    const month = Number(parts[5]);
    const delta = Number(parts[6]);
    // تاریخ‌های سفر فقط در سال جاری پذیرفته می‌شوند؛ تقویم در همان سال می‌ماند.
    const nextMonth = Math.max(1, Math.min(12, month + delta));
    const nextYear = Number(todayJalali().split("/")[0]);
    const ss = await getSession(chatId);
    await showTourCalendar(chatId, mode, nextYear, nextMonth, ss?.data || {}, cb?.message?.message_id || null);
    return;
  }
  if (data.startsWith("TOUR_CAL_DAY_")) {
    const parts = data.split("_"); // TOUR CAL DAY MODE YEAR MONTH DAY
    const mode = parts[3];
    const year = Number(parts[4]), month = Number(parts[5]), day = Number(parts[6]);
    const date = `${year}/${String(month).padStart(2,"0")}/${String(day).padStart(2,"0")}`;
    const checked = validateTravelDate(date);
    if (!checked.ok) {
      await sendMessage(chatId, "❌ این تاریخ قابل انتخاب نیست. لطفاً امروز یا یکی از روزهای آینده در سال جاری را انتخاب کنید.");
      return;
    }
    const ss = await getSession(chatId);
    const d = ss?.data || {};
    if (mode === "IN") {
      const updatedArrival = { ...d, departureDate: checked.normalized };
      if (d.dateEditMode === "IN") {
        const arrivalDay = jalaliToDay(checked.normalized);
        const returnDay = d.returnDate ? jalaliToDay(d.returnDate) : 0;
        if (returnDay > arrivalDay) {
          updatedArrival.nights = returnDay - arrivalDay;
          delete updatedArrival.dateEditMode;
          if (hasTourConfirmationDetails(updatedArrival)) await showConfirm(chatId, updatedArrival);
          else await askNights(chatId, updatedArrival);
          return;
        }
        delete updatedArrival.returnDate;
        updatedArrival.dateEditMode = "OUT";
        await askTourOut(chatId, updatedArrival, cb?.message?.message_id || null);
        return;
      }
      await askTourOut(chatId, updatedArrival, cb?.message?.message_id || null);
      return;
    }
    if (!d.departureDate || jalaliToDay(checked.normalized) <= jalaliToDay(d.departureDate)) {
      await editMessageText(
        chatId,
        cb?.message?.message_id,
        `❌ تاریخ خروج باید بعد از تاریخ ورود باشد.
📅 تاریخ ورود: ${d.departureDate}
لطفاً تاریخ خروج دیگری انتخاب کنید:`,
        calendarKeyboard(year, month, "OUT", d.returnDate, d.departureDate || "")
      ).catch(async () => {
        await sendMessage(chatId, "❌ تاریخ خروج باید بعد از تاریخ ورود باشد. لطفاً روز دیگری انتخاب کنید.", calendarKeyboard(year, month, "OUT", d.returnDate, d.departureDate || ""));
      });
      return;
    }
    const updatedData = { ...d, returnDate: checked.normalized };
    if (d.dateEditMode === "OUT") {
      updatedData.nights = jalaliToDay(checked.normalized) - jalaliToDay(d.departureDate);
      delete updatedData.dateEditMode;
      if (hasTourConfirmationDetails(updatedData)) await showConfirm(chatId, updatedData);
      else await askNights(chatId, updatedData);
      return;
    }

    // نمایش مرتب تاریخ‌ها: ابتدا ورود و سپس خروج؛ دکمه‌های ویرایش هم در دسترس می‌مانند.
    const dateConfirmation = `✅ تاریخ‌ها ثبت شد\n📅 ورود به مشهد: ${d.departureDate}\n📅 خروج از مشهد: ${checked.normalized}`;
    try {
      await editMessageText(chatId, cb?.message?.message_id, dateConfirmation, tourDateEditKeyboard());
    } catch (e) {
      console.log("Date confirmation edit fallback:", e.message);
      await sendMessage(chatId, dateConfirmation, tourDateEditKeyboard());
    }
    await askNights(chatId, updatedData);
    return;
  }
  if (data.startsWith("TOUR_CHILD_AGE_")) {
    const parts = data.split("_");
    const index = Number(parts[3]);
    const ageCode = parts.slice(4).join("_");
    const ageMap = { UNDER2: "under2", AGE2_3: "2to3", AGE3_5: "3to5", AGE5_12: "5to12" };
    const selectedAge = ageMap[ageCode];
    const ss = await getSession(chatId);
    if (!ss || ss.state !== "TOUR_CHILD_AGE_PICK" || !selectedAge) return;
    const d = ss.data || {};
    const ages = Array.isArray(d.childAges) ? [...d.childAges] : [];
    if (index !== ages.length + 1) return;
    ages.push(selectedAge);
    await askChildAge(chatId, { ...d, childAges: ages });
    return;
  }

  if (["ADMIN_DIAMOND_STATUS", "ADMIN_DIAMOND_ENABLE", "ADMIN_DIAMOND_DISABLE"].includes(data)) {
    if (!isAdmin(chatId)) {
      await sendMessage(chatId, "⛔ این بخش فقط برای مدیر ربات فعال است.");
      return;
    }
    if (data === "ADMIN_DIAMOND_ENABLE") {
      await setDiamondEnabled(true);
      await sendMessage(chatId, "✅ طرح الماس فعال شد. توضیحات اصلی طرح برای مشتریان نمایش داده می‌شود.", managerCalcMenu());
      return;
    }
    if (data === "ADMIN_DIAMOND_DISABLE") {
      await setDiamondEnabled(false);
      await sendMessage(chatId, "⛔ طرح الماس غیرفعال شد. توضیح غیرفعال بودن طرح و پرداخت نقدی برای مشتریان نمایش داده می‌شود.", managerCalcMenu());
      return;
    }
    await sendMessage(chatId,
      `تنظیم وضعیت وام طرح الماس\n\nوضعیت فعلی: ${diamondEnabledCache ? "فعال ✅" : "غیرفعال ⛔"}\n\nوقتی طرح غیرفعال باشد، متن اطلاع‌رسانی و پرداخت نقدی نمایش داده می‌شود؛ با فعال‌سازی، توضیحات اصلی طرح نمایش داده خواهد شد.`,
      { inline_keyboard: [
        [{ text: "✅ فعال کردن طرح الماس", callback_data: "ADMIN_DIAMOND_ENABLE" }],
        [{ text: "⛔ غیرفعال کردن طرح الماس", callback_data: "ADMIN_DIAMOND_DISABLE" }],
        [{ text: "🔙 بازگشت به محاسبات مدیر", callback_data: "ADMIN_CALC_EXIT" }]
      ] }
    );
    return;
  }

  if (["ADMIN_NARVAN_STATUS", "ADMIN_NARVAN_ENABLE", "ADMIN_NARVAN_DISABLE", "ADMIN_NARVAN_OVER_LIMIT", "ADMIN_NARVAN_OVER_LIMIT_ENABLE", "ADMIN_NARVAN_OVER_LIMIT_DISABLE"].includes(data)) {
    if (!isAdmin(chatId)) {
      await sendMessage(chatId, "⛔ این بخش فقط برای مدیر ربات فعال است.");
      return;
    }
    if (data === "ADMIN_NARVAN_OVER_LIMIT_ENABLE") {
      await setNarvanOverLimitEnabled(true);
      const current = await getSession(chatId);
      const currentData = current?.data || {};
      const previousCalc = currentData.calculation;
      let recalculated = false;

      // اگر مدیر همین حالا نتیجه محاسبه وام بالای سقف را روی صفحه داشته باشد،
      // با فعال‌کردن مجوز، همان محاسبه فوراً دوباره انجام و نمایش داده می‌شود.
      if (current?.state === "ADMIN_CALC" && previousCalc && previousCalc.paymentType === "loan" && Number(previousCalc.finalPrice || 0) > 100000000) {
        try {
          let updated;
          if (String(currentData.type || previousCalc.type || "").toUpperCase() === "RAIL" || previousCalc.routeInfo) {
            updated = PRICING.calculateRailTour({ ...currentData, paymentType: "loan", allowNarvanOverLimit: true });
            await saveSession(chatId, "ADMIN_CALC", { ...currentData, paymentType: "loan", calculation: updated });
            await sendMessage(chatId, "✅ مجوز فعال شد و محاسبه قبلی تور ریلی خودکار به‌روزرسانی شد.\n\n" + PRICING.formatRailCalculation(updated), managerCalcMenu(Boolean(currentData.requestCode), currentData.requestCode || ""));
          } else {
            updated = PRICING.calculateManualTour({ ...currentData, type: currentData.type || previousCalc.type || "AIR", paymentType: "loan", allowNarvanOverLimit: true, manualProfit: currentData.manualProfit ?? previousCalc.profitPerPerson });
            await saveSession(chatId, "ADMIN_CALC", { ...currentData, paymentType: "loan", manualProfit: currentData.manualProfit ?? previousCalc.profitPerPerson, calculation: updated });
            await sendMessage(chatId, "✅ مجوز فعال شد و محاسبه قبلی تور خودکار به‌روزرسانی شد.\n\n" + PRICING.formatManualCalculation(updated), managerCalcMenu(Boolean(currentData.requestCode), currentData.requestCode || ""));
          }
          if (currentData.requestCode) {
            await pool.query(`UPDATE requests SET payload = payload || $2::jsonb, updated_at = NOW() WHERE request_code=$1`, [currentData.requestCode, JSON.stringify({ calculation: updated, totalCost: Number(updated.finalPrice || 0), calculatedAt: new Date().toISOString() })]);
          }
          recalculated = true;
        } catch (error) {
          console.error("Narvan over-limit auto recalculation error:", error);
        }
      }

      if (!recalculated) {
        await sendMessage(chatId, "✅ محاسبه وام برای تورهای بالای ۱۰۰ میلیون تومان مجاز شد. از این به بعد اگر نتیجه محاسبه وام بالای سقف روی صفحه باشد، با فعال‌سازی مجوز خودکار به‌روزرسانی می‌شود. برای محاسبه جدید هم این مجوز اعمال خواهد شد.", managerCalcMenu());
      }
      return;
    }
    if (data === "ADMIN_NARVAN_OVER_LIMIT_DISABLE") {
      await setNarvanOverLimitEnabled(false);
      await sendMessage(chatId, "🔒 محاسبه وام برای تورهای بالای ۱۰۰ میلیون تومان غیرفعال شد.", managerCalcMenu());
      return;
    }
    if (data === "ADMIN_NARVAN_OVER_LIMIT") {
      await sendMessage(chatId,
        `اجازه وام برای تورهای بالای ۱۰۰ میلیون تومان\n\nوضعیت فعلی: ${narvanOverLimitEnabledCache ? "مجاز ✅" : "غیرمجاز ⛔"}\n\nدر صورت فعال‌سازی، برای هزینه‌های بالای ۱۰۰ میلیون تومان، سقف فعلی وام یعنی ۳۰ میلیون تومان محاسبه می‌شود و باقی مبلغ به‌عنوان پرداخت مشتری نمایش داده می‌شود. این تنظیم فقط محاسبات مدیر را تحت تأثیر قرار می‌دهد.`,
        { inline_keyboard: [
          [{ text: "✅ اجازه محاسبه وام بالای ۱۰۰ میلیون", callback_data: "ADMIN_NARVAN_OVER_LIMIT_ENABLE" }],
          [{ text: "⛔ غیرفعال کردن این اجازه", callback_data: "ADMIN_NARVAN_OVER_LIMIT_DISABLE" }],
          [{ text: "🔙 بازگشت به محاسبات مدیر", callback_data: "ADMIN_CALC_EXIT" }]
        ] }
      );
      return;
    }
    if (data === "ADMIN_NARVAN_ENABLE") {
      await setNarvanEnabled(true);
      await sendMessage(chatId, "✅ وام طرح نارون فعال شد. درخواست‌های جدید وام قابل ثبت هستند.", managerCalcMenu());
      return;
    }
    if (data === "ADMIN_NARVAN_DISABLE") {
      await setNarvanEnabled(false);
      await sendMessage(chatId, "⛔ وام طرح نارون غیرفعال شد. ثبت درخواست جدید وام متوقف شد؛ پرداخت نقدی همچنان فعال است.", managerCalcMenu());
      return;
    }
    await sendMessage(chatId,
      `تنظیم وضعیت وام طرح نارون\n\nوضعیت فعلی: ${narvanEnabledCache ? "فعال ✅" : "غیرفعال ⛔"}\n\nدر حالت غیرفعال، مشتریان فقط می‌توانند پرداخت نقدی را انتخاب کنند.`,
      { inline_keyboard: [
        [{ text: "✅ فعال کردن وام نارون", callback_data: "ADMIN_NARVAN_ENABLE" }],
        [{ text: "⛔ غیرفعال کردن وام نارون", callback_data: "ADMIN_NARVAN_DISABLE" }],
        [{ text: "🔙 بازگشت به محاسبات مدیر", callback_data: "ADMIN_CALC_EXIT" }]
      ] }
    );
    return;
  }

  /*
   * =======================================================
   * بازخورد مشتری
   * =======================================================
   */
  if (data.startsWith("FEEDBACK_RATE:")) {
    const parts = data.split(":");
    const code = parts[1];
    const index = Number(parts[2]);
    const rating = Number(parts[3]);
    const session = await getSession(chatId);
    const feedbackItems = session?.data?.feedbackItems || BASE_FEEDBACK_ITEMS;

    if (!session || session.state !== "FEEDBACK_RATING" || session.data?.requestCode !== code || index < 0 || index >= feedbackItems.length || rating < 1 || rating > 5) {
      // Instead of ignoring old/stale inline buttons, explain and restart from the request if possible.
      const reqResult = await pool.query(
        "SELECT request_code, user_id, applicant_name, payload, payment_type, status FROM requests WHERE request_code=$1 AND user_id=$2 LIMIT 1",
        [code, String(chatId)]
      );
      if (reqResult.rows.length && !reqResult.rows[0].payload?.feedbackCompleted) {
        await sendMessage(chatId, "🔄 نظرسنجی قبلی منقضی شده بود؛ از سؤال اول دوباره شروع می‌کنیم.");
        await startFeedback(reqResult.rows[0]);
      } else {
        await sendMessage(chatId, "ℹ️ این دکمه مربوط به نظرسنجی فعال نیست. اگر نیاز دارید، از پشتیبانی سفر مشهد توس کمک بگیرید.");
      }
      return;
    }

    const feedback = { ...(session.data.feedback || {}), [String(index)]: rating };
    const next = index + 1;

    if (next < feedbackItems.length) {
      await saveSession(chatId, "FEEDBACK_RATING", { ...session.data, feedback, feedbackItems, itemIndex: next });
      await sendMessage(chatId, `${feedbackItems[next]}\n\nاز ۱ تا ۵ امتیاز بدهید:`, feedbackRatingKeyboard(next, code));
    } else {
      await saveSession(chatId, "FEEDBACK_TEXT", { ...session.data, feedback, feedbackItems, itemIndex: next });
      await sendMessage(chatId, "🙏 ممنون از امتیازهایی که دادید.\n\nاگر پیشنهادی، انتقادی یا خاطره‌ای از سفر دارید، برای ما ارسال کنید.\n\n✍️ می‌توانید متن بفرستید یا «⏭️ فعلاً ندارم» را بزنید.", {
        keyboard: [[{ text: "⏭️ فعلاً ندارم" }]], resize_keyboard: true
      });
    }
    return;
  }

  if (data.startsWith("FEEDBACK_CONSENT_YES:") || data.startsWith("FEEDBACK_CONSENT_NO:")) {
    const parts = data.split(":");
    const code = parts[1];
    const session = await getSession(chatId);
    if (!session || session.state !== "FEEDBACK_CONSENT" || session.data?.requestCode !== code) return;
    await finishFeedback(chatId, session.data, data.startsWith("FEEDBACK_CONSENT_YES:"));
    return;
  }

  /*
   * =======================================================
   * تورها
   * =======================================================
   */

  if (data === "NARVAN_TOURS") {
    await saveSession(chatId, "TOUR_MENU", {});
    await sendMessage(chatId, "🌟 کمپین آف دی‌ماه ۱۴۰۵\n\nنوع سفر را انتخاب کنید:", tourMenu());
    return;
  }

  if (data === "NARVAN_BACK") {
    await sendMessage(chatId, "🏠 صفحه اصلی", mainKeyboard());
    return;
  }

  if (data.startsWith("CAMPAIGN_HOTEL:")) {
    const current = await getSession(chatId);
    if (!current || current.state !== "TOUR_HOTEL_PICK") {
      await sendMessage(chatId, "این انتخاب منقضی شده است. لطفاً درخواست سفر را از ابتدا آغاز کنید.");
      return;
    }
    const hotel = Campaign.HOTELS[data.split(":")[1]];
    if (!hotel) {
      await sendMessage(chatId, "هتل انتخاب‌شده معتبر نیست.", Campaign.hotelKeyboard());
      return;
    }
    const tourData = {
      ...(current.data || {}),
      hotelId: hotel.id,
      hotelName: hotel.name,
      hotelPricePerPersonPerNight: hotel.pricePerPersonPerNight
    };
    await sendMessage(chatId, Campaign.hotelDescription(hotel));
    const now = todayJalali().split("/").map(Number);
    await showTourCalendar(chatId, "IN", now[0], now[1], tourData);
    return;
  }

  if (
    data.startsWith("TOUR_")
  ) {

    /*
     * فقط هتل - فعال
     */
    if (
      data ===
      "TOUR_HOTEL"
    ) {
      await startTour(
        chatId,
        "HOTEL"
      );
      return;
    }

    /*
     * انتخاب پرداخت
     */
    if (data === "TOUR_PAYMENT_CASH" || data === "TOUR_PAYMENT_SNAPPAY") {
      const s = await getSession(chatId);
      if (!s) return;
      const tourData = {
        ...s.data,
        paymentType: data === "TOUR_PAYMENT_SNAPPAY" ? "snappay" : "cash"
      };
      const savedProfile = await getCustomerProfile(chatId);
      if (savedProfile) {
        await askTourProfileChoice(chatId, tourData, savedProfile);
      } else {
        await askName(chatId, tourData);
      }

      return;
    }

    // انتخاب استفاده از اطلاعات ذخیره‌شده یا ورود اطلاعات تازه
    if (data === "TOUR_PROFILE_USE" || data === "TOUR_PROFILE_NEW") {
      const current = await getSession(chatId);
      if (!current || current.state !== "TOUR_PROFILE_CHOICE") return;
      const d = { ...(current.data || {}) };
      const profile = d.savedProfile || {};
      delete d.savedProfile;
      if (data === "TOUR_PROFILE_USE" && profile.applicant_name && validPhone(profile.phone)) {
        d.applicantName = profile.applicant_name;
        d.phone = profile.phone;
        await continueAfterTourPhone(chatId, d);
      } else {
        await askName(chatId, d);
      }
      return;
    }

    if (data === "TOUR_PROFILE_SAVE_YES" || data === "TOUR_PROFILE_SAVE_NO") {
      const current = await getSession(chatId);
      if (!current || current.state !== "TOUR_PROFILE_CONSENT") return;
      const d = { ...(current.data || {}) };
      if (data === "TOUR_PROFILE_SAVE_YES") {
        await saveCustomerProfile(chatId, d.applicantName, d.phone);
      }
      await continueAfterTourPhone(chatId, d);
      return;
    }

    /*
     * ثبت درخواست
     */
    if (
      data ===
      "TOUR_SUBMIT"
    ) {
      await submitRequest(
        chatId
      );
      return;
    }

    /*
     * اصلاح
     */
    if (
      data ===
      "TOUR_EDIT"
    ) {
      const s =
        await getSession(
          chatId
        );

      await startTour(
        chatId,
        s?.data?.tourType ||
          "BUS"
      );

      return;
    }

    /*
     * لغو
     */
    if (
      data ===
      "TOUR_CANCEL"
    ) {
      await clearSession(
        chatId
      );

      await sendMessage(
        chatId,
        "❌ درخواست لغو شد.",
        mainKeyboard()
      );

      return;
    }

    /*
     * بازگشت
     */
    if (
      data ===
      "TOUR_BACK"
    ) {
      await goBack(
        chatId
      );
      return;
    }

    // کاروان‌ها فعلاً فعال نیستند
    if (
      data === "TOUR_CARAVAN_BUS" ||
      data === "TOUR_CARAVAN_RAIL"
    ) {
      await clearSession(chatId);
      await sendMessage(
        chatId,
        "ℹ️ جهت اطلاعات بیشتر درباره کاروان اتوبوسی و کاروان ریلی، لطفاً با مدیر تماس بگیرید.\n\n📞 ۰۹۱۷۷۷۰۰۹۶۱",
        mainKeyboard()
      );
      return;
    }

    const map = {
      TOUR_AIR: "AIR",
      TOUR_RAIL: "RAIL",
      TOUR_BUS: "BUS"
    };

    if (map[data]) {
      await startTour(
        chatId,
        map[data]
      );
      return;
    }
  }

  /*
   * =======================================================
   * صفحه اصلی
   * =======================================================
   */

  if (
    data ===
      "BACK_MAIN" ||
    data ===
      "DIAMOND_BACK"
  ) {
    await clearSession(
      chatId
    );

    await sendMessage(
      chatId,
      "🏠 صفحه اصلی",
      mainKeyboard()
    );

    return;
  }

  /*
   * =======================================================
   * تأیید درخواست
   * =======================================================
   */

  if (
    data.startsWith(
      "APPROVE_REQUEST:"
    )
  ) {
    await approveRequest(
      chatId,
      data.split(":")[1]
    );

    return;
  }

  /*
   * =======================================================
   * رد درخواست
   * =======================================================
   */

  if (
    data.startsWith(
      "REJECT_REQUEST:"
    )
  ) {
    await rejectRequest(
      chatId,
      data.split(":")[1]
    );

    return;
  }

  /*
   * =======================================================
   * ارسال مبلغ برای مشتری
   * =======================================================
   */

  if (
    data.startsWith(
      "SEND_CALC_AMOUNT:"
    ) &&
    isAdmin(chatId)
  ) {
    const code =
      data.substring(
        "SEND_CALC_AMOUNT:"
          .length
      );

    await sendCalculatedAmountToCustomer(
      chatId,
      code
    );

    return;
  }

  /*
   * =======================================================
   * محاسبه ریلی
   * =======================================================
   */

  if (
    data ===
      "ADMIN_RAIL_CALC" &&
    isAdmin(chatId)
  ) {
    await startRailCalc(
      chatId
    );
    return;
  }

  /*
   * =======================================================
   * اتصال درخواست هتل به محاسبه
   * =======================================================
   */

  if (
    data.startsWith(
      "CALC_HOTEL_REQUEST:"
    ) &&
    isAdmin(chatId)
  ) {
    const code =
      data.substring(
        "CALC_HOTEL_REQUEST:"
          .length
      );

    const rr =
      await pool.query(
        "SELECT * FROM requests WHERE request_code=$1",
        [code]
      );

    if (!rr.rows.length) {
      await sendMessage(
        chatId,
        "❌ درخواست پیدا نشد."
      );

      return;
    }

    const rq =
      rr.rows[0];

    const p =
      rq.payload || {};

    await startHotelCalc(
      chatId,
      {
        requestCode: code,

        applicantName:
          rq.applicant_name ||
          "",

        phone:
          rq.phone || "",

        adults:
          Number(
            p.adults || 0
          ),

        children:
          Number(p.children || 0),
        infants: Number(p.infants || 0),
        child2to3: Number(p.child2to3 || 0),
        child3to5: Number(p.child3to5 || 0),
        child5to12: Number(p.child5to12 || 0),

        nights:
          Number(
            p.nights || 0
          ),
        hotelPricePerPersonPerNight: Number(p.hotelPricePerPersonPerNight || 0),
        hotelName: p.hotelName || "",

        paymentType:
          p.paymentType ||
          rq.payment_type ||
          "cash"
      }
    );

    return;
  }

  /*
   * =======================================================
   * اتصال درخواست ریلی به محاسبه
   * =======================================================
   */

  if (
    data.startsWith(
      "CALC_REQUEST:"
    ) &&
    isAdmin(chatId)
  ) {
    const code =
      data.split(":")[1];

    const rr =
      await pool.query(
        "SELECT * FROM requests WHERE request_code=$1",
        [code]
      );

    if (!rr.rows.length) {
      await sendMessage(
        chatId,
        "❌ درخواست پیدا نشد."
      );

      return;
    }

    const rq =
      rr.rows[0];

    const p =
      rq.payload || {};

    const nationalCode =
      p.nationalCode ||
      p.national_code ||
      rq.national_code ||
      "";

    await startRailCalc(
      chatId,
      {
        requestCode: code,

        applicantName:
          rq.applicant_name ||
          "",

        phone:
          rq.phone ||
          "",

        nationalCode,

        adults:
          Number(
            p.adults || 0
          ),

        infants: Number(p.infants || 0),
        child2to3: Number(p.child2to3 || 0),
        child3to5: Number(p.child3to5 || 0),
        child5to12: Number(p.child5to12 || 0),
        children: Number(p.children ?? (Number(p.child2to3 || 0) + Number(p.child3to5 || 0) + Number(p.child5to12 || 0))),

        nights:
          Number(
            p.nights || 0
          ),
        hotelPricePerPersonPerNight: Number(p.hotelPricePerPersonPerNight || 0),
        hotelName: p.hotelName || "",

        paymentType:
          p.paymentType ||
          rq.payment_type ||
          "cash"
      }
    );

    return;
  }

  /*
   * =======================================================
   * انتخاب مسیر ریلی
   * =======================================================
   */

  if (
    data.startsWith(
      "RAIL_ROUTE:"
    ) &&
    isAdmin(chatId)
  ) {
    const route =
      data.split(":")[1];

    const trains =
      PRICING.getTrainsForRoute(
        route
      );

    const rows =
      trains.map(t => [
        {
          text:
            `🚆 ${t.train} | ${t.stars} | ${t.berth || ""} | ${money(t.ticket)} تومان`,
          callback_data:
            `RAIL_TRAIN:${t.key}`
        }
      ]);

    rows.push([
      {
        text: "🔙 تغییر مسیر",
        callback_data:
          "ADMIN_RAIL_CALC"
      }
    ]);

    const ss =
      await getSession(
        chatId
      );

    await saveSession(
      chatId,
      "RAIL_TRAIN",
      {
        ...(ss?.data || {}),
        route
      }
    );

    await sendMessage(
      chatId,
      "🚆 قطار موردنظر را انتخاب کنید:",
      {
        inline_keyboard:
          rows
      }
    );

    return;
  }

  /*
   * =======================================================
   * انتخاب قطار
   * =======================================================
   */

  if (
    data.startsWith(
      "RAIL_TRAIN:"
    ) &&
    isAdmin(chatId)
  ) {
    const trainKey =
      data.split(":")[1];

    const ss =
      await getSession(
        chatId
      );

    const d =
      ss?.data || {};

    const train =
      PRICING
        .getTrainsForRoute(
          d.route ||
            "AHVAZ"
        )
        .find(
          x =>
            x.key ===
            trainKey
        );

    if (!train) {
      await sendMessage(
        chatId,
        "❌ قطار پیدا نشد."
      );

      return;
    }

    await saveSession(
      chatId,
      "RAIL_BERTH",
      {
        ...d,
        trainKey
      }
    );

    const berth =
      train.berth || "";

    await sendMessage(
      chatId,
      `✅ ${train.train} انتخاب شد.

⭐ درجه: ${train.stars}
🚆 نوع کوپه: ${berth}
💰 بزرگسال هر مسیر: ${money(train.ticket)} تومان
👧 کودک هر مسیر: ${money(train.childTicket ?? (train.ticket * Number(train.childTicketPercent || trainChildTicketPercentCache) / 100))} تومان
👶 نوزاد هر مسیر: ${train.infantTicket ? money(train.infantTicket) + " تومان" : "رایگان"}

🚆 وضعیت اجاره کوپه را انتخاب کنید:`,
      {
        inline_keyboard: [
          [
            {
              text:
                "🚫 بدون اجاره کوپه",
              callback_data:
                "RAIL_BERTH_NONE"
            }
          ],
          [
            {
              text:
                `🚆 اجاره کوپه ${berth}`,
              callback_data:
                "RAIL_BERTH_RENT"
            }
          ],
          [
            {
              text:
                "🔙 تغییر قطار",
              callback_data:
                `RAIL_ROUTE:${d.route || "AHVAZ"}`
            }
          ]
        ]
      }
    );

    return;
  }

  /*
   * =======================================================
   * اجاره / عدم اجاره کوپه
   * =======================================================
   */

  if (
    (
      data ===
        "RAIL_BERTH_NONE" ||
      data ===
        "RAIL_BERTH_RENT"
    ) &&
    isAdmin(chatId)
  ) {
    const ss =
      await getSession(
        chatId
      );

    if (!ss) return;

    const d =
      ss.data || {};

    const trainKey =
      d.trainKey;

    if (!trainKey) {
      await sendMessage(
        chatId,
        "❌ قطار انتخاب نشده است. لطفاً دوباره قطار را انتخاب کنید."
      );
      return;
    }

    const train =
      PRICING
        .getTrainsForRoute(
          d.route ||
            "AHVAZ"
        )
        .find(
          x =>
            x.key ===
            trainKey
        );

    if (!train) {
      await sendMessage(
        chatId,
        "❌ قطار انتخاب‌شده پیدا نشد."
      );
      return;
    }

    const berthOption =
      data ===
      "RAIL_BERTH_RENT"
        ? (
            train.berth ||
            "6 تخته"
          )
        : "بدون اجاره";

    const berthText =
      berthOption ===
      "بدون اجاره"
        ? "🚫 بدون اجاره کوپه"
        : `🚆 اجاره ${berthOption}`;

    const preAdults =
      Number(
        d.adults || 0
      );

    const preNights =
      Number(
        d.nights || 0
      );

    const savedHotelPrice = Number(d.hotelPricePerPersonPerNight || 0);
    const selectedTrain = PRICING.getTrainsForRoute(d.route || "AHVAZ").find(t => t.key === trainKey);
    const defaultPercent = Number(selectedTrain?.childTicketPercent || trainChildTicketPercentCache);
    const hasHotelPrice = savedHotelPrice > 0;

    const nextState =
      preAdults > 0 && preNights > 0
        ? (hasHotelPrice ? "RAIL_CHILD_PERCENT_INPUT" : "RAIL_HOTEL")
        : "RAIL_ADULTS";

    await saveSession(chatId, nextState, {
      ...d, trainKey, berthOption,
      ...(preAdults > 0 && preNights > 0 && hasHotelPrice
        ? { childTicketPercent: defaultPercent, useCustomChildPercent: false }
        : {})
    });

    if (preAdults > 0 && preNights > 0) {
      if (hasHotelPrice) {
        await sendMessage(chatId, `${berthText}

👨 تعداد بزرگسال: ${preAdults}
🌙 تعداد شب: ${preNights}
🏨 هتل انتخابی: ${d.hotelName || "ثبت‌شده در درخواست"}
💰 نرخ هتل ثبت‌شده: ${money(savedHotelPrice)} تومان برای هر نفر / هر شب

✅ قیمت هتل از درخواست مشتری دریافت شد و نیازی به ورود مجدد نیست.
🎫 نرخ کودک این قطار: ${defaultPercent}٪

برای استفاده از نرخ ثبت‌شده کودک عدد ۰ یا برای درصد دلخواه عددی بین ۱ تا ۱۰۰ را وارد کنید:`);
      } else {
        await sendMessage(chatId, `${berthText}

👨 تعداد بزرگسال: ${preAdults}
🌙 تعداد شب: ${preNights}

🏨 قیمت هتل هر نفر / هر شب را وارد کنید:`);
      }
    } else {
      await sendMessage(chatId, `${berthText}

👨 تعداد بزرگسال را وارد کنید:`);
    }

    return;
  }

  /*
   * =======================================================
   * محاسبه نهایی ریلی
   * =======================================================
   */

  if (["TRAIN_CHILD_PERCENT_60", "TRAIN_CHILD_PERCENT_65", "TRAIN_CHILD_PERCENT_70"].includes(data) && isAdmin(chatId)) {
    const selected = Number(data.split("_").pop());
    trainChildTicketPercentCache = selected;
    await pool.query(`INSERT INTO narvan_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value, updated_at=NOW()`, ["train_child_ticket_percent", String(selected)]);
    const ss = await getSession(chatId);
    const d = { ...(ss?.data || {}), childTicketPercent: selected };
    await saveSession(chatId, "RAIL_PAYMENT", d);
    await sendMessage(chatId, `✅ درصد بلیت کودک قطار روی ${selected}٪ ذخیره شد.\n💳 نوع محاسبه را انتخاب کنید:`, { inline_keyboard: [
      [{ text: "💵 نقدی", callback_data: "RAIL_PAYMENT_CASH" }, { text: "🌳 وام طرح نارون", callback_data: "RAIL_PAYMENT_LOAN" }],
      [{ text: "🔙 خروج", callback_data: "ADMIN_CALC_EXIT" }]
    ] });
    return;
  }

  if (
    (
      data ===
        "RAIL_PAYMENT_CASH" ||
      data ===
        "RAIL_PAYMENT_LOAN"
    ) &&
    isAdmin(chatId)
  ) {
    const ss =
      await getSession(
        chatId
      );

    if (!ss) return;

    const d =
      ss.data || {};

    try {
      const result =
        PRICING.calculateRailTour({
          ...d,
          allowNarvanOverLimit: narvanOverLimitEnabledCache,

          paymentType:
            data ===
            "RAIL_PAYMENT_LOAN"
              ? "loan"
              : "cash",

          childHotelPercent:
            50,

          childTicketPercent:
            Number(d.childTicketPercent || trainChildTicketPercentCache),
          useCustomChildPercent: Boolean(d.useCustomChildPercent),

          berthOption:
            d.berthOption ||
            "بدون اجاره"
        });

      /*
       * ذخیره محاسبه داخل درخواست
       */
      if (
        d.requestCode
      ) {
        await pool.query(
          `UPDATE requests
           SET payload = payload || $2::jsonb,
               updated_at = NOW()
           WHERE request_code=$1`,
          [
            d.requestCode,
            JSON.stringify({
              calculation:
                result,

              totalCost:
                Number(
                  result.finalPrice ??
                  result.finalCost ??
                  result.totalCost ??
                  0
                ),

              calculatedAt:
                new Date().toISOString()
            })
          ]
        );
      }

      /*
       * نگه داشتن session
       */
      await saveSession(
        chatId,
        "ADMIN_CALC",
        {
          ...d,
          calculation:
            result
        }
      );

      let out =
        PRICING.formatRailCalculation(
          result
        );

      if (
        d.requestCode
      ) {
        out += `

🆔 درخواست: ${
          d.requestCode
        }
👤 متقاضی: ${
          d.applicantName ||
          ""
        }
📱 تلفن: ${
          d.phone || ""
        }
🪪 کد ملی: ${
          d.nationalCode ||
          "ثبت نشده"
        }`;
      }

      await sendMessage(
        chatId,
        out,
        managerCalcMenu(
          Boolean(
            d.requestCode
          ),
          d.requestCode ||
            ""
        )
      );

    } catch (e) {
      console.error(
        "Rail calculation error:",
        e
      );

      await sendMessage(
        chatId,
        `❌ خطا در محاسبه:
${e.message}`
      );
    }

    return;
  }

  /*
   * =======================================================
   * پرداخت محاسبه دستی تور اتوبوسی
   * =======================================================
   */

  if (
    (data === "BUS_PAYMENT_CASH" ||
      data === "BUS_PAYMENT_LOAN") &&
    isAdmin(chatId)
  ) {
    const s = await getSession(chatId);

    if (!s || s.state !== "MAN_BUS_PAYMENT_SELECT") {
      return;
    }

    const d = s.data || {};

    if (data === "BUS_PAYMENT_CASH") {
      await saveSession(chatId, "MAN_BUS_PROFIT", d);
      await sendMessage(chatId, "💵 سود هر نفر برای محاسبه نقدی را وارد کنید:");
    } else {
      await saveSession(chatId, "MAN_BUS_LOAN_PROFIT", d);
      await sendMessage(
        chatId,
        "💎 سود طرح نارون برای هر نفر ۵٬۰۰۰٬۰۰۰ تومان است. لطفاً عدد ۵۰۰۰۰۰۰ را وارد کنید:"
      );
    }

    return;
  }

  /*
   * =======================================================
   * پرداخت محاسبه تور هوایی
   * =======================================================
   */

  if (
    (data === "AIR_PAYMENT_CASH" ||
      data === "AIR_PAYMENT_LOAN") &&
    isAdmin(chatId)
  ) {
    const s = await getSession(chatId);

    if (!s || s.state !== "MAN_AIR_PAYMENT_SELECT") {
      return;
    }

    const d = s.data || {};

    if (data === "AIR_PAYMENT_CASH") {
      await finishAirCalc(
        chatId,
        d,
        "cash",
        3500000
      );
    } else {
      await saveSession(
        chatId,
        "MAN_AIR_LOAN_PROFIT",
        d
      );

      await sendMessage(
        chatId,
        "💎 سود طرح نارون برای هر نفر ۵٬۰۰۰٬۰۰۰ تومان است. لطفاً عدد ۵۰۰۰۰۰۰ را وارد کنید:"
      );
    }

    return;
  }

  /*
   * =======================================================
   * اتصال درخواست هوایی به محاسبه
   * =======================================================
   */

  if (
    data.startsWith("CALC_AIR_REQUEST:") &&
    isAdmin(chatId)
  ) {
    const code = data.substring("CALC_AIR_REQUEST:".length);

    const rr = await pool.query(
      "SELECT * FROM requests WHERE request_code=$1",
      [code]
    );

    if (!rr.rows.length) {
      await sendMessage(chatId, "❌ درخواست پیدا نشد.");
      return;
    }

    const rq = rr.rows[0];
    const p = rq.payload || {};

    await saveSession(
      chatId,
      "MAN_AIR_TICKET_ADULT_OUT",
      {
        type: "AIR",
        requestCode: code,
        applicantName: rq.applicant_name || "",
        phone: rq.phone || "",
        nationalCode: p.nationalCode || p.national_code || rq.national_code || "",
        adults: Number(p.adults || 0),
        infants: Number(p.infants || 0),
        child2to3: Number(p.child2to3 || 0),
        child3to5: Number(p.child3to5 || 0),
        child5to12: Number(p.child5to12 || 0),
        children: Number(p.children || 0),
        nights: Number(p.nights || 0),
        hotelAdult: Number(p.hotelPricePerPersonPerNight || 0),
        hotelPricePerPersonPerNight: Number(p.hotelPricePerPersonPerNight || 0),
        hotelName: p.hotelName || "",
        paymentType: p.paymentType || rq.payment_type || "cash"
      }
    );

    await sendMessage(
      chatId,
      `✈️ محاسبه تور هوایی\n\n🆔 درخواست: ${code}\n👤 متقاضی: ${rq.applicant_name || ""}\n👨 بزرگسال ۱۲ سال به بالا: ${Number(p.adults || 0)} نفر\n👶 نوزاد ۱۰ روزه تا زیر ۲ سال: ${Number(p.infants || 0)} نفر\n👧 کودک ۲ تا زیر ۳ سال: ${Number(p.child2to3 || 0)} نفر\n👧 کودک ۳ تا زیر ۵ سال: ${Number(p.child3to5 || 0)} نفر\n👦 کودک ۵ تا زیر ۱۲ سال: ${Number(p.child5to12 || 0)} نفر\n🌙 تعداد شب: ${Number(p.nights || 0)}\n\n✈️ مبلغ بلیت رفت هر بزرگسال را وارد کنید:`
    );

    return;
  }

  /*
   * =======================================================
   * اتصال درخواست اتوبوسی به محاسبه
   * =======================================================
   */

  if (
    data.startsWith("CALC_BUS_REQUEST:") &&
    isAdmin(chatId)
  ) {
    const code = data.substring("CALC_BUS_REQUEST:".length);

    const rr = await pool.query(
      "SELECT * FROM requests WHERE request_code=$1",
      [code]
    );

    if (!rr.rows.length) {
      await sendMessage(chatId, "❌ درخواست پیدا نشد.");
      return;
    }

    const rq = rr.rows[0];
    const p = rq.payload || {};

    await saveSession(chatId, "MAN_BUS_TICKET", {
      type: "BUS",
      requestCode: code,
      applicantName: rq.applicant_name || "",
      phone: rq.phone || "",
      nationalCode: p.nationalCode || p.national_code || rq.national_code || "",
      adults: Number(p.adults || 0),
      infants: Number(p.infants || 0),
      child2to3: Number(p.child2to3 || 0),
      child3to5: Number(p.child3to5 || 0),
      child5to12: Number(p.child5to12 || 0),
      children: Number(p.children || 0),
      nights: Number(p.nights || 0),
      hotelAdult: Number(p.hotelPricePerPersonPerNight || 0),
      hotelPricePerPersonPerNight: Number(p.hotelPricePerPersonPerNight || 0),
      hotelName: p.hotelName || "",
      paymentType: p.paymentType || rq.payment_type || "cash",
      childPercent: 100,
      childHotelPercent: 50
    });

    await sendMessage(
      chatId,
      `🚌 محاسبه درخواست تور اتوبوسی\n\n🆔 درخواست: ${code}\n👤 متقاضی: ${rq.applicant_name || ""}\n👨 بزرگسال ۱۲ سال به بالا: ${Number(p.adults || 0)} نفر\n👶 نوزاد ۱۰ روزه تا زیر ۲ سال: ${Number(p.infants || 0)} نفر\n👧 کودک ۲ تا زیر ۳ سال: ${Number(p.child2to3 || 0)} نفر\n👧 کودک ۳ تا زیر ۵ سال: ${Number(p.child3to5 || 0)} نفر\n👦 کودک ۵ تا زیر ۱۲ سال: ${Number(p.child5to12 || 0)} نفر\n🌙 تعداد شب: ${Number(p.nights || 0)}\n🏨 هتل انتخابی: ${p.hotelName || "ثبت نشده"}\n💰 نرخ هتل ثبت‌شده هر نفر / هر شب: ${money(p.hotelPricePerPersonPerNight || 0)} تومان\n\n🎫 قیمت واقعی بلیت رفت و برگشت هر نفر را وارد کنید:`
    );

    return;
  }

  /*
   * =======================================================
   * محاسبه اختصاصی تور اتوبوسی
   * بلیت رفت و برگشت هر صندلی = ۴٬۰۰۰٬۰۰۰ تومان
   * کودک ۳ تا کمتر از ۵ سال نیز صندلی کامل دارد.
   * =======================================================
   */

  if (
    data === "ADMIN_MANUAL_BUS" &&
    isAdmin(chatId)
  ) {
    await saveSession(chatId, "MAN_ADULTS", {
      type: "BUS",
      busTicketRoundTrip: 4000000
    });

    await sendMessage(
      chatId,
      "🚌 محاسبه تور اتوبوسی\n\n🎫 بلیت رفت و برگشت هر صندلی: ۴٬۰۰۰٬۰۰۰ تومان\n👶 کودک ۳ تا کمتر از ۵ سال: بلیت کامل\n\n👨 تعداد بزرگسال را وارد کنید:"
    );
    return;
  }

  /*
   * =======================================================
   * سایر محاسبات دستی
   * =======================================================
   */

  if (
    data.startsWith(
      "ADMIN_MANUAL_"
    ) &&
    isAdmin(chatId)
  ) {
    const type =
      data.replace(
        "ADMIN_MANUAL_",
        ""
      );

    await saveSession(
      chatId,
      "MAN_ADULTS",
      {
        type
      }
    );

    await sendMessage(
      chatId,
      `🧮 محاسبه دستی ${type}

👨 تعداد بزرگسال:`
    );

    return;
  }

  /*
   * =======================================================
   * خروج از محاسبات
   * =======================================================
   */

  if (
    data ===
      "ADMIN_CALC_EXIT" &&
    isAdmin(chatId)
  ) {
    await saveSession(
      chatId,
      "MAIN",
      {}
    );

    await sendMessage(
      chatId,
      "✅ خروج از محاسبات مدیر.",
      mainKeyboard()
    );

    return;
  }
}

/*
 * =========================================================
 * برگشت در فرم
 * =========================================================
 */

async function goBack(
  chatId
) {
  const s =
    await getSession(
      chatId
    );

  const d =
    s?.data || {};

  const state =
    s?.state;

  if (
    state ===
    "TOUR_DATE_OUT"
  ) {
    return startTour(
      chatId,
      d.tourType
    );
  }

  if (
    state ===
    "TOUR_NIGHTS"
  ) {
    return askTourOut(
      chatId,
      d
    );
  }

  if (
    state ===
    "TOUR_ADULTS"
  ) {
    return askNights(
      chatId,
      d
    );
  }

  if (
    state ===
    "TOUR_CHILDREN"
  ) {
    return askAdults(
      chatId,
      d
    );
  }

  if (
    state ===
    "TOUR_PAYMENT"
  ) {
    return askChildren(
      chatId,
      d
    );
  }

  if (
    state ===
    "TOUR_NAME"
  ) {
    return askPayment(
      chatId,
      d
    );
  }

  if (
    state ===
    "TOUR_PHONE"
  ) {
    return askName(
      chatId,
      d
    );
  }

  if (
    state ===
    "TOUR_NATIONAL"
  ) {
    return askPhone(
      chatId,
      d
    );
  }

  await clearSession(
    chatId
  );

  await sendMessage(
    chatId,
    "🏠 صفحه اصلی",
    mainKeyboard()
  );
}

/*
 * =========================================================
 * WEBHOOK
 * =========================================================
 */

app.post(
  "/webhook",
  async (
    req,
    res
  ) => {
    res.sendStatus(200);

    try {
      const update = req.body || {};
      const updateChatId = update.message
        ? getChatId(update.message)
        : update.callback_query
          ? getChatId(update.callback_query.message || { from: update.callback_query.from })
          : "";

      // علاوه بر حذف آپدیت تکراری، پیام‌های متفاوت یک مدیر را هم
      // به ترتیب پردازش می‌کنیم تا state بین دو پیام جابه‌جا نشود.
      await serializeChatUpdate(updateChatId, async () => {
        // شناسه خود پیام بله را در اولویت می‌گذاریم؛ اگر یک پیام
        // با update_id متفاوت دوباره تحویل شود، پاسخ آن نباید وارد مرحله بعد شود.
        const messageChatId = update.message
          ? String(update.message.chat?.id ?? update.message.sender?.id ?? update.message.from?.id ?? "")
          : "";
        const updateKey = update.message?.message_id != null
          ? `message:${messageChatId}:${String(update.message.message_id)}`
          : update.callback_query?.id
            ? `callback:${String(update.callback_query.id)}`
            : update.update_id != null
              ? `update:${String(update.update_id)}`
              : null;

        if (updateKey) {
          const claimed = await pool.query(
            `INSERT INTO processed_webhook_updates(update_key)
             VALUES($1) ON CONFLICT(update_key) DO NOTHING
             RETURNING update_key`,
            [updateKey]
          );
          if (claimed.rowCount === 0) {
            console.log("↩️ Duplicate Bale update ignored:", updateKey);
            return;
          }
        }

        if (update.message) await handleMessage(update.message);
        if (update.callback_query) await handleCallback(update.callback_query);
      });

    } catch (e) {
      console.error(
        "❌ Webhook error:",
        e
      );
    }
  }
);

/*
 * =========================================================
 * صفحه تست Render
 * =========================================================
 */

app.get(
  "/narvan-poster.png",
  (req, res) => res.sendFile(__dirname + "/narvan-poster.png")
);

app.get(
  "/",
  (
    req,
    res
  ) =>
    res.send(
      "Safar Mashhad Toos Bot is running ✅"
    )
);

/*
 * =========================================================
 * START SERVER
 * =========================================================
 */

(async () => {
  try {
    await initDB();

    try {
      await FoodModule.init({
        sendMessage,
        sendPhoto,
        bale,
        adminId: CONFIG.ADMIN_CHAT_ID,
        businessPosterUrl: BUSINESS_POSTERS.food
      });
      if (FoodModule.isEnabled()) {
        console.log("✅ Maman Hosna module connected; food data uses FOOD_DATABASE_URL separately.");
      }
    } catch (foodError) {
      console.error("⚠️ Maman Hosna module could not initialize; travel service will remain available:", foodError.message);
      await FoodModule.shutdown().catch(() => {});
    }

    app.listen(
      CONFIG.PORT,
      "0.0.0.0",
      async () => {
        console.log(
          `🚀 Server running on port ${CONFIG.PORT}`
        );

        // Register the webhook for the currently configured Bale bot token.
        const webhookUrl = `${PUBLIC_BASE_URL}/webhook`;
        try {
          const webhookResult = await bale("setWebhook", { url: webhookUrl });
          if (webhookResult.result === true) {
            console.log("✅ Bale webhook registered:", webhookUrl);
          } else {
            console.error("⚠️ Bale webhook registration returned an unexpected result:", webhookResult);
          }
        } catch (webhookError) {
          console.error("❌ Bale webhook registration failed:", webhookError.message);
        }

        setTimeout(runFeedbackScheduler, 15000);
        setInterval(runFeedbackScheduler, 30 * 60 * 1000);
      }
    );

  } catch (e) {
    console.error(
      "❌ Startup error:",
      e
    );

    process.exit(1);
  }
})();
