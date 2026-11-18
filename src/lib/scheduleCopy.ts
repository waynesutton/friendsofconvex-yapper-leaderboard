// Every public sentence that mentions when the board refreshes. Built from
// the active schedule in convex/syncSchedule.ts, so flipping the admin switch
// rewrites the home page, About, and Weekly live. Public copy only: nothing
// here names admins, manual refreshes, costs, or deployment settings, and
// tests/scheduleCopy.test.ts keeps it that way.

import { formatDayLabel } from "../../convex/rankingDays";
import {
  type BoardSyncMode,
  boardScheduleLabel,
  boardSyncTimeLabel,
  nextBoardSyncDay,
} from "../../convex/syncSchedule";

// Copy with one inline link: `before` + link text + `after`. A null link
// renders the whole sentence as plain text.
export type LinkedCopy = { before: string; link: string | null; after: string };

// Hero meta line next to the last update time. Null hides it.
export function heroScheduleLine(mode: BoardSyncMode): string | null {
  return boardScheduleLabel(mode);
}

// Second line of the freshness chip tooltip. Null when paused.
export function nextRefreshLine(mode: BoardSyncMode, now: number): string | null {
  const day = nextBoardSyncDay(mode, now);
  const time = boardSyncTimeLabel(mode);
  return day && time ? `Next refresh ${formatDayLabel(day)} at ${time}` : null;
}

// Board kicker: names the 7 day window by the day it ends, since a weekly
// board's "last 7 days" stops being true by Thursday.
export function boardKicker(viewDay: string | null, latestDay: string | null): string {
  if (viewDay) return `Saved board · 7 days ending ${formatDayLabel(viewDay)}`;
  return latestDay
    ? `Latest board · 7 days ending ${formatDayLabel(latestDay)}`
    : "Latest board · Last 7 days";
}

export function latestDayLabel(latestDay: string): string {
  return `Latest · ${formatDayLabel(latestDay)}`;
}

// Board notices, visitor wording only. Operator detail stays on /admin.
export const BOARD_NOTICES = {
  notConnected: "Numbers are on the way. This board is not connected to X yet.",
  firstRefreshPending: "Numbers arrive with the first refresh.",
  firstRefreshFailed: "Numbers arrive once the first refresh finishes.",
  unscannedRows:
    "Some rows have not been checked for Convex mentions yet. They fill in on the next refresh.",
  noImpressions:
    "X is not reporting impressions right now, so the Convex ranking falls back to engagement.",
} as const;

export function refreshFailedNotice(lastUpdated: string, willRetry: boolean): string {
  return `Showing numbers from ${lastUpdated}. The latest refresh did not finish${
    willRetry ? ", and the board will try again." : "."
  }`;
}

// About, section 04.
export function aboutFreshCopy(mode: BoardSyncMode): LinkedCopy {
  const sameRun =
    "Every active profile is refreshed in the same run, in join order, no matter how big the board gets. The seven day window is measured from that run.";
  if (mode === "weekly") {
    return {
      before: `Convex refreshes the board every Friday at ${boardSyncTimeLabel(mode)}. Numbers hold until the next Friday, so a count can sit up to a week behind live X, and everyone gets a new shot at moving up each week. ${sameRun} That run is a `,
      link: "Convex cron job",
      after:
        ". After each run the board saves that ranking, so the arrows next to the date show where everyone stood the week before.",
    };
  }
  if (mode === "daily") {
    return {
      before: `Convex refreshes the board once a day at ${boardSyncTimeLabel(mode)}, so a number can be up to a day behind live X counts, and everyone gets a new shot at moving up after the next good yap. ${sameRun} That run is a `,
      link: "Convex cron job",
      after:
        ". After each run the board saves that day's ranking and keeps the last 7 days, so the arrows next to the date show where everyone stood earlier in the week.",
    };
  }
  return {
    before: `${sameRun} The date beside the board shows when the numbers were last read from X. After each run the board saves that ranking, so the arrows next to the date show where everyone stood before.`,
    link: null,
    after: "",
  };
}

// About, section 08. The link is "weekly page".
export function aboutWeeklyCopy(mode: BoardSyncMode): LinkedCopy {
  const time = boardSyncTimeLabel(mode);
  return {
    before: time
      ? `Every Friday, right after the ${time} refresh, each board's top 10 for the week is saved on the `
      : "Whenever the board refreshes on a Friday, each board's top 10 for the week is saved on the ",
    link: "weekly page",
    after:
      ". It is the same ranking the board shows after that refresh, so it covers the seven days before it. Weeks stay up for good, and each board gets its own card to share on X.",
  };
}

// Weekly page header line.
export function weeklyHeaderCopy(mode: BoardSyncMode): string {
  const time = boardSyncTimeLabel(mode);
  return time
    ? `Each board's top 10 over the last 7 days, frozen every Friday after the ${time} refresh. Every week stays here.`
    : "Each board's top 10 over the last 7 days, frozen on Fridays after the board refreshes. Every week stays here.";
}

// Weekly page empty state. The link is "live board".
export const WEEKLY_EMPTY_COPY: LinkedCopy = {
  before: "The first one is saved after the Friday refresh. The ",
  link: "live board",
  after: " shows the latest numbers.",
};

// Every public string for one mode, for the copy guard test.
export function allPublicScheduleCopy(mode: BoardSyncMode, now: number): Array<string> {
  const linked = (copy: LinkedCopy) => `${copy.before}${copy.link ?? ""}${copy.after}`;
  return [
    heroScheduleLine(mode) ?? "",
    nextRefreshLine(mode, now) ?? "",
    boardKicker(null, "2026-11-13"),
    boardKicker("2026-11-06", "2026-11-13"),
    latestDayLabel("2026-11-13"),
    ...Object.values(BOARD_NOTICES),
    refreshFailedNotice("Nov 13, 2:00 PM PST", true),
    linked(aboutFreshCopy(mode)),
    linked(aboutWeeklyCopy(mode)),
    weeklyHeaderCopy(mode),
    linked(WEEKLY_EMPTY_COPY),
  ];
}
