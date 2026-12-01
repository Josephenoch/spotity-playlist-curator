/**
 * Calendar/timezone utilities. PostgreSQL (make_timestamptz) is the source of
 * truth for ranking boundaries; these helpers mirror it for request
 * validation, "previous month" resolution, playlist naming and status output.
 */
import { MONTHLY_GENERATION_CRON } from "./config.ts";

export interface YearMonth {
  year: number;
  month: number; // 1-12
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function isValidTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatterCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(tz, f);
  }
  return f;
}

/** Wall-clock components of `date` in `tz`. */
export function zonedParts(date: Date, tz: string): ZonedParts {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/** Offset (ms) of `tz` from UTC at instant `date`: local = utc + offset. */
export function tzOffsetMs(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** UTC instant of local midnight (00:00) on the given date in `tz`. */
export function zonedMidnightToUtc(year: number, month: number, day: number, tz: string): Date {
  const naive = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = naive - tzOffsetMs(new Date(naive), tz);
  // Re-evaluate once in case the offset differs at the corrected instant (DST).
  const second = naive - tzOffsetMs(new Date(guess), tz);
  if (second !== guess) guess = second;
  return new Date(guess);
}

/** Half-open UTC interval [start, end) covering the calendar month in `tz`. */
export function monthBoundsUtc(year: number, month: number, tz: string): { start: Date; end: Date } {
  const next = nextMonth({ year, month });
  return {
    start: zonedMidnightToUtc(year, month, 1, tz),
    end: zonedMidnightToUtc(next.year, next.month, 1, tz),
  };
}

export function nextMonth({ year, month }: YearMonth): YearMonth {
  return month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
}

export function prevMonth({ year, month }: YearMonth): YearMonth {
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
}

/** The calendar month containing `now` in `tz`. */
export function currentMonth(now: Date, tz: string): YearMonth {
  const p = zonedParts(now, tz);
  return { year: p.year, month: p.month };
}

/** The most recent fully completed calendar month at `now` in `tz`. */
export function previousCompletedMonth(now: Date, tz: string): YearMonth {
  return prevMonth(currentMonth(now, tz));
}

/** True once the month has fully ended in `tz`. */
export function isMonthComplete(ym: YearMonth, now: Date, tz: string): boolean {
  return monthBoundsUtc(ym.year, ym.month, tz).end.getTime() <= now.getTime();
}

export function monthName(month: number): string {
  return MONTH_NAMES[month - 1];
}

export function playlistName({ year, month }: YearMonth): string {
  return `${monthName(month)} ${year} | Top 30`;
}

export function playlistDescription({ year, month }: YearMonth): string {
  return `My 30 most played songs in ${monthName(month)} ${year}, generated automatically from my Spotify listening history.`;
}

/** Next scheduled monthly-generation run (UTC cron `0 1 2 * *`) strictly after `now`. */
export function nextMonthlyGeneration(now: Date): Date {
  const { dayOfMonth, hourUtc, minuteUtc } = MONTHLY_GENERATION_CRON;
  let y = now.getUTCFullYear();
  let m = now.getUTCMonth();
  for (let i = 0; i < 3; i++) {
    const candidate = new Date(Date.UTC(y, m, dayOfMonth, hourUtc, minuteUtc, 0));
    if (candidate.getTime() > now.getTime()) return candidate;
    m++;
    if (m > 11) {
      m = 0;
      y++;
    }
  }
  throw new Error("unreachable");
}
