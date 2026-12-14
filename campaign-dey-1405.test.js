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
