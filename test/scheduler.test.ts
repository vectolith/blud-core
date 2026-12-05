import { test } from "node:test";
import assert from "node:assert/strict";
import { cronMatches, minuteKey } from "../src/core/scheduler.js";

const at = (iso: string) => new Date(iso);

test("cron matches exact minute and hour", () => {
  assert.equal(cronMatches("30 9 * * *", at("2026-03-04T09:30:00")), true);
  assert.equal(cronMatches("30 9 * * *", at("2026-03-04T09:31:00")), false);
});

test("cron supports steps, ranges and lists", () => {
  assert.equal(cronMatches("*/15 * * * *", at("2026-03-04T10:45:00")), true);
  assert.equal(cronMatches("*/15 * * * *", at("2026-03-04T10:46:00")), false);
  assert.equal(cronMatches("0 9-17 * * *", at("2026-03-04T13:00:00")), true);
  assert.equal(cronMatches("0 9-17 * * *", at("2026-03-04T18:00:00")), false);
  assert.equal(cronMatches("0,30 * * * *", at("2026-03-04T10:30:00")), true);
});

test("day-of-week uses Sunday=0 and accepts 7", () => {
  // 2026-03-08 is a Sunday.
  assert.equal(cronMatches("0 12 * * 0", at("2026-03-08T12:00:00")), true);
  assert.equal(cronMatches("0 12 * * 7", at("2026-03-08T12:00:00")), true);
  assert.equal(cronMatches("0 12 * * 1", at("2026-03-08T12:00:00")), false);
});

test("minutes are unique per wall clock minute", () => {
  assert.equal(minuteKey(at("2026-03-04T10:45:10")), minuteKey(at("2026-03-04T10:45:59")));
  assert.notEqual(minuteKey(at("2026-03-04T10:45:10")), minuteKey(at("2026-03-04T10:46:10")));
});

test("invalid expressions throw", () => {
  assert.throws(() => cronMatches("not a cron", new Date()));
  assert.throws(() => cronMatches("99 * * * *", new Date()));
});
