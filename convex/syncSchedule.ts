// When the automatic board refresh runs. One source for the schedule and the
// words that describe it, so the hourly tick, the admin panel, and the public
// copy can never disagree. No imports, so the client and tests load it
// directly, same as rankingDays.ts.

export type BoardSyncMode = "weekly" | "daily" | "off";
export const BOARD_SYNC_MODES: ReadonlyArray<BoardSyncMode> = ["weekly", "daily", "off"];
export const DEFAULT_BOARD_SYNC: BoardSyncMode = "weekly";

// The hourly tick fires at minute 0 (crons.ts), so a slot hour of 14 runs at
// 2:00 PM. Keep the two in sync.
const TICK_MINUTE = 0;
const SLOTS: Record<Exclude<BoardSyncMode, "off">, { hour: number; fridayOnly: boolean }> = {
  weekly: { hour: 14, fridayOnly: true },
  daily: { hour: 8, fridayOnly: false },
};

type PacificClock = { day: string; hour: number; weekday: number };

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_MS = 24 * 60 * 60 * 1000;

// Day key, 24 hour clock hour, and weekday (0 is Sunday) in Pacific time,
// DST included.
function pacificClock(timestamp: number): PacificClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(new Date(timestamp));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return {
    day: `${part("year")}-${part("month")}-${part("day")}`,
    hour: Number(part("hour")) % 24,
    weekday: WEEKDAYS.indexOf(part("weekday")),
  };
}

function shiftDayKey(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  return new Date(date.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

// A pass is due when today is a slot day, the Pacific slot hour has arrived,
// and no full pass (scheduled or manual) has started since that hour today.
// Catch up stays inside the slot day, so turning the schedule back on midweek
// never fires a surprise pass.
export function isBoardSyncDue(
  mode: BoardSyncMode,
  now: number,
  lastRunStartedAt: number | null,
): boolean {
  if (mode === "off") return false;
  const slot = SLOTS[mode];
  const clock = pacificClock(now);
  if (slot.fridayOnly && clock.weekday !== 5) return false;
  if (clock.hour < slot.hour) return false;
  if (lastRunStartedAt === null) return true;
  const last = pacificClock(lastRunStartedAt);
  return last.day < clock.day || (last.day === clock.day && last.hour < slot.hour);
}

// Pacific day key of the next automatic refresh, or null when paused.
export function nextBoardSyncDay(mode: BoardSyncMode, now: number): string | null {
  if (mode === "off") return null;
  const slot = SLOTS[mode];
  const clock = pacificClock(now);
  if (!slot.fridayOnly) {
    return clock.hour < slot.hour ? clock.day : shiftDayKey(clock.day, 1);
  }
  if (clock.weekday === 5 && clock.hour < slot.hour) return clock.day;
  const daysAhead = (5 - clock.weekday + 7) % 7 || 7;
  return shiftDayKey(clock.day, daysAhead);
}

// "2:00 PM Pacific", or null when paused.
export function boardSyncTimeLabel(mode: BoardSyncMode): string | null {
  if (mode === "off") return null;
  const hour = SLOTS[mode].hour;
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${String(TICK_MINUTE).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"} Pacific`;
}

// "Fridays at 2:00 PM Pacific", "Daily at 8:00 AM Pacific", or null when paused.
export function boardScheduleLabel(mode: BoardSyncMode): string | null {
  const time = boardSyncTimeLabel(mode);
  if (time === null) return null;
  return mode === "weekly" ? `Fridays at ${time}` : `Daily at ${time}`;
}
