import {
  OPENING_HOURS,
  STORE_TIMEZONE,
  weekdayInTimeZone,
} from "@/lib/deliveryConfig";

/**
 * The venue printer polls /api/print/poll every few seconds, 24/7. Outside
 * service hours there is nothing to print, so the poll route answers "empty"
 * without touching Redis. The window is generous on both sides so late
 * accepts, re-prints and test tickets around service still go out.
 *
 * Set `SDP_QUIET_HOURS=off` in Vercel env to disable.
 */
const WAKE_BEFORE_OPEN_MIN = 120;
const STAY_AFTER_CLOSE_MIN = 180;
const DAY_MIN = 24 * 60;

function brusselsMinuteOfDay(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: STORE_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** [start, end) minutes-of-day when the printer queue must be served for `weekday`. */
function activeWindow(weekday: number): [number, number] | null {
  const windows = OPENING_HOURS[weekday];
  if (!windows?.length) return null;
  const first = windows[0];
  const last = windows[windows.length - 1];
  return [
    first.openHour * 60 + first.openMinute - WAKE_BEFORE_OPEN_MIN,
    last.closeHour * 60 + last.closeMinute + STAY_AFTER_CLOSE_MIN,
  ];
}

export function isPrintQuietHours(now: Date = new Date()): boolean {
  if (process.env.SDP_QUIET_HOURS?.trim().toLowerCase() === "off") return false;

  const minute = brusselsMinuteOfDay(now);
  const weekday = weekdayInTimeZone(now);

  const today = activeWindow(weekday);
  if (today && minute >= today[0] && minute < today[1]) return false;

  // Yesterday's window may run past midnight.
  const yesterday = activeWindow((weekday + 6) % 7);
  if (yesterday && yesterday[1] > DAY_MIN && minute < yesterday[1] - DAY_MIN) {
    return false;
  }

  return true;
}
