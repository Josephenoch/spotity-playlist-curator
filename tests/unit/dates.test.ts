import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  currentMonth,
  isMonthComplete,
  isValidTimezone,
  monthBoundsUtc,
  nextMonthlyGeneration,
  playlistDescription,
  playlistName,
  previousCompletedMonth,
  zonedMidnightToUtc,
} from "../../supabase/functions/_shared/dates.ts";

const LAGOS = "Africa/Lagos"; // UTC+1 all year, no DST

Deno.test("Africa/Lagos: January 2027 = [2026-12-31T23:00Z, 2027-01-31T23:00Z)", () => {
  const { start, end } = monthBoundsUtc(2027, 1, LAGOS);
  assertEquals(start.toISOString(), "2026-12-31T23:00:00.000Z");
  assertEquals(end.toISOString(), "2027-01-31T23:00:00.000Z");
});

Deno.test("Africa/Lagos: December rolls over into next year", () => {
  const { start, end } = monthBoundsUtc(2026, 12, LAGOS);
  assertEquals(start.toISOString(), "2026-11-30T23:00:00.000Z");
  assertEquals(end.toISOString(), "2026-12-31T23:00:00.000Z");
});

Deno.test("Africa/Lagos: February in a leap year", () => {
  const { start, end } = monthBoundsUtc(2028, 2, LAGOS);
  assertEquals(start.toISOString(), "2028-01-31T23:00:00.000Z");
  assertEquals(end.toISOString(), "2028-02-29T23:00:00.000Z");
});

Deno.test("UTC and DST zones resolve correctly", () => {
  assertEquals(monthBoundsUtc(2027, 3, "UTC").start.toISOString(), "2027-03-01T00:00:00.000Z");
  // New York: EST (-5) on Mar 1, EDT (-4) on Apr 1
  const ny = monthBoundsUtc(2027, 3, "America/New_York");
  assertEquals(ny.start.toISOString(), "2027-03-01T05:00:00.000Z");
  assertEquals(ny.end.toISOString(), "2027-04-01T04:00:00.000Z");
  // Positive offset with half hour
  assertEquals(zonedMidnightToUtc(2027, 1, 1, "Asia/Kolkata").toISOString(), "2026-12-31T18:30:00.000Z");
});

Deno.test("Lagos boundary: 23:30Z on Jan 31 is already February locally", () => {
  const instant = new Date("2027-01-31T23:30:00Z");
  assertEquals(currentMonth(instant, LAGOS), { year: 2027, month: 2 });
  assertEquals(currentMonth(instant, "UTC"), { year: 2027, month: 1 });
  assertEquals(previousCompletedMonth(instant, LAGOS), { year: 2027, month: 1 });
  assertEquals(previousCompletedMonth(instant, "UTC"), { year: 2026, month: 12 });
});

Deno.test("previous completed month at the scheduled cron instant (2nd, 01:00 UTC)", () => {
  assertEquals(previousCompletedMonth(new Date("2027-01-02T01:00:00Z"), LAGOS), { year: 2026, month: 12 });
  assertEquals(previousCompletedMonth(new Date("2027-03-02T01:00:00Z"), LAGOS), { year: 2027, month: 2 });
});

Deno.test("isMonthComplete respects the user's timezone", () => {
  const jan = { year: 2027, month: 1 };
  assert(!isMonthComplete(jan, new Date("2027-01-31T22:59:59Z"), LAGOS));
  assert(isMonthComplete(jan, new Date("2027-01-31T23:00:00Z"), LAGOS));
  assert(!isMonthComplete(jan, new Date("2027-01-31T23:00:00Z"), "UTC"));
});

Deno.test("next monthly generation run", () => {
  assertEquals(nextMonthlyGeneration(new Date("2026-12-01T09:00:00Z")).toISOString(), "2026-12-02T01:00:00.000Z");
  assertEquals(nextMonthlyGeneration(new Date("2026-12-02T01:00:00Z")).toISOString(), "2027-01-02T01:00:00.000Z");
  assertEquals(nextMonthlyGeneration(new Date("2026-12-20T00:00:00Z")).toISOString(), "2027-01-02T01:00:00.000Z");
});

Deno.test("playlist naming format", () => {
  assertEquals(playlistName({ year: 2027, month: 1 }), "January 2027 | Top 30");
  assertEquals(playlistName({ year: 2026, month: 12 }), "December 2026 | Top 30");
  assertEquals(
    playlistDescription({ year: 2027, month: 1 }),
    "My 30 most played songs in January 2027, generated automatically from my Spotify listening history.",
  );
});

Deno.test("timezone validation", () => {
  assert(isValidTimezone("Africa/Lagos"));
  assert(isValidTimezone("UTC"));
  assert(!isValidTimezone("Mars/Olympus"));
  assert(!isValidTimezone(""));
});
