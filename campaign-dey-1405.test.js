"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Campaign = require("./campaign-dey-1405");

test("all four campaign hotels have a positive per-person nightly rate", () => {
  assert.equal(Object.keys(Campaign.HOTELS).length, 4);
  for (const hotel of Object.values(Campaign.HOTELS)) {
    assert.ok(hotel.pricePerPersonPerNight > 0);
  }
});

test("peak date range includes its first and last days", () => {
  assert.equal(Campaign.isPeakDate("1405/10/01"), true);
  assert.equal(Campaign.isPeakDate("1405/10/04"), true);
  assert.equal(Campaign.isPeakDate("1405/10/15"), true);
  assert.equal(Campaign.isPeakDate("1405/10/18"), true);
});

test("dates outside peak ranges have no surcharge", () => {
  assert.equal(Campaign.isPeakDate("1405/09/30"), false);
  assert.equal(Campaign.isPeakDate("1405/10/05"), false);
  assert.equal(Campaign.isPeakDate("1405/10/14"), false);
  assert.equal(Campaign.isPeakDate("1405/10/19"), false);
});

test("peak surcharge is 100,000 toman per person, not per night", () => {
  assert.equal(Campaign.getPeakSurcharge("1405/10/02", 3), 300000);
  assert.equal(Campaign.getPeakSurcharge("1405/10/02", 0), 0);
  assert.equal(Campaign.getPeakSurcharge("1405/10/02", -2), 0);
});

test("Snapppay uplift is 15 percent after adding peak surcharge", () => {
  const result = Campaign.calculateCustomerTotal(6840000, "1405/10/02", 2);
  assert.equal(result.baseAmount, 6840000);
  assert.equal(result.peakSurcharge, 200000);
  assert.equal(result.campaignBase, 7040000);
  assert.equal(result.snapPayMarkup, 1056000);
  assert.equal(result.customerTotal, 8096000);
});

test("date normalization accepts one-digit month and day", () => {
  assert.equal(Campaign.isPeakDate("1405-10-1"), true);
});

const PRICING = require("./pricing");

test("cash tour accepts manager-entered profit and adds no SnappPay markup", () => {
  const result = PRICING.calculateManualTour({
    type: "BUS", adults: 1, nights: 1, ticketAdult: 1000000,
    hotelAdult: 1000000, manualProfit: 2500000, paymentType: "cash"
  });
  assert.equal(result.hotelTotal, 1000000);
  assert.equal(result.profitPerPerson, 2500000);
  assert.equal(result.snapPayMarkup, 0);
  assert.equal(result.finalPrice, 5000000);
});

test("SnappPay adds 15 percent once to the complete tour total", () => {
  const result = PRICING.calculateManualTour({
    type: "BUS", adults: 1, nights: 1, ticketAdult: 1000000,
    hotelAdult: 1000000, manualProfit: 2500000, paymentType: "snappay"
  });
  assert.equal(result.hotelTotal, 1000000);
  assert.equal(result.baseFinalPrice, 5000000);
  assert.equal(result.snapPayMarkup, 750000);
  assert.equal(result.finalPrice, 5750000);
});

test("rail tour accepts manager-entered profit and adds SnappPay only when selected", () => {
  const cash = PRICING.calculateRailTour({
    route: "AHVAZ", trainKey: "AHVAZ_6", adults: 1, nights: 1,
    hotelPricePerPersonPerNight: 1000000, manualProfit: 2500000, paymentType: "cash"
  });
  const snap = PRICING.calculateRailTour({
    route: "AHVAZ", trainKey: "AHVAZ_6", adults: 1, nights: 1,
    hotelPricePerPersonPerNight: 1000000, manualProfit: 2500000, paymentType: "snappay"
  });
  assert.equal(cash.profitPerPerson, 2500000);
  assert.equal(cash.snapPayMarkup, 0);
  assert.equal(snap.baseFinalPrice, cash.finalPrice);
  assert.equal(snap.snapPayMarkup, Math.round(snap.baseFinalPrice * 0.15));
});
