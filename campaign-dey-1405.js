"use strict";

// کمپین آف دی‌ماه ۱۴۰۵
const HOTELS = {
  DAREH_REZA: {
    id: "DAREH_REZA",
    name: "هتل دره‌الرضا",
    pricePerPersonPerNight: 1140000,
    previousPrice: 1300000,
    description: "پارکینگ، کمتر از ۵ دقیقه تا حرم، اتاق‌های روشن و سرویس ایرانی"
  },
  BAGHER_OLLOUM: {
    id: "BAGHER_OLLOUM",
    name: "هتل باقرالعلوم",
    pricePerPersonPerNight: 1300000,
    previousPrice: 1550000,
    description: "تازه بازسازی‌شده، اتاق‌های روشن و فرش‌شده، سرویس ایرانی و فرنگی"
  },
  GHASR_NILI: {
    id: "GHASR_NILI",
    name: "هتل قصر نیلی",
    pricePerPersonPerNight: 2140000,
    previousPrice: 2200000,
    description: "غذای بوفه و سلف‌سرویس، ۶ تا ۷ نوع غذا، پارکینگ و آشپزخانه مرکزی"
  },
  VIP_AYATOLLAH: {
    id: "VIP_AYATOLLAH",
    name: "هتل VIP آیت‌الله خامنه‌ای",
    pricePerPersonPerNight: 2090000,
    previousPrice: 2300000,
    description: "صبحانه بوفه، انتخاب ناهار یا شام، حدود ۳ دقیقه تا حرم و اقامتگاه نوساز"
  }
};

const SNAPPPAY_URL = "https://social.snapppay.site/mmvq4";
const SNAPPPAY_MARKUP = 0.15;
const PEAK_SURCHARGE_PER_PERSON = 100000;
const BOOKING_START = "1405/09/25";
const BOOKING_END = "1405/09/27";
const PEAK_RANGES = [
  ["1405/10/01", "1405/10/04"],
  ["1405/10/15", "1405/10/18"]
];

function normalizeJalali(value) {
  return String(value || "").replace(/-/g, "/").split("/").map(x => String(Number(x)).padStart(2, "0")).join("/");
}
function isPeakDate(date) {
  const d = normalizeJalali(date);
  return PEAK_RANGES.some(([from, to]) => d >= normalizeJalali(from) && d <= normalizeJalali(to));
}
function getPeakSurcharge(date, people) {
  return isPeakDate(date) ? Math.max(0, Number(people) || 0) * PEAK_SURCHARGE_PER_PERSON : 0;
}
function calculateCustomerTotal(baseAmount, date, people) {
  const base = Math.max(0, Math.round(Number(baseAmount) || 0));
  const peakSurcharge = getPeakSurcharge(date, people);
  const campaignBase = base + peakSurcharge;
  const snapPayMarkup = Math.round(campaignBase * SNAPPPAY_MARKUP);
  return {
    baseAmount: base,
    peakSurcharge,
    campaignBase,
    snapPayMarkup,
    customerTotal: campaignBase + snapPayMarkup
  };
}
function hotelKeyboard() {
  return {
    inline_keyboard: Object.values(HOTELS).map(h => [{
      text: `🏨 ${h.name} | ${h.pricePerPersonPerNight.toLocaleString("fa-IR")} تومان`,
      callback_data: `CAMPAIGN_HOTEL:${h.id}`
    }]).concat([[{ text: "🔙 بازگشت", callback_data: "BACK_MAIN" }]])
  };
}
function hotelDescription(hotel) {
  return `🏨 ${hotel.name}\n💰 هر نفر / هر شب: ${hotel.pricePerPersonPerNight.toLocaleString("fa-IR")} تومان\n💸 قیمت قبلی: ${hotel.previousPrice.toLocaleString("fa-IR")} تومان\n\n${hotel.description}`;
}
module.exports = {
  HOTELS, SNAPPPAY_URL, SNAPPPAY_MARKUP, PEAK_SURCHARGE_PER_PERSON,
  BOOKING_START, BOOKING_END, PEAK_RANGES, isPeakDate, getPeakSurcharge,
  calculateCustomerTotal, hotelKeyboard, hotelDescription
};
