import { describe, expect, test } from "vitest";
import { BOARD_SYNC_MODES, boardScheduleLabel, boardSyncTimeLabel } from "../convex/syncSchedule";
import {
  aboutFreshCopy,
  aboutWeeklyCopy,
  allPublicScheduleCopy,
  heroScheduleLine,
  nextRefreshLine,
  weeklyHeaderCopy,
} from "../src/lib/scheduleCopy";

// Thu, Nov 19, 2026 at 10 AM PST.
const NOW = Date.parse("2026-11-19T18:00:00Z");

// Words that belong on admin pages, never on public ones.
const ADMIN_TERMS =
  /admin|X_BEARER|token|spend cap|billing|cost|\$|sync everyone|refresh all|rescan|deployment|env var|allowlist|rate limit/i;

describe.each(BOARD_SYNC_MODES)("%s public copy", (mode) => {
  test("never mentions admin details", () => {
    for (const line of allPublicScheduleCopy(mode, NOW)) {
      expect(line).not.toMatch(ADMIN_TERMS);
    }
  });

  test("never puts a dash between words", () => {
    for (const line of allPublicScheduleCopy(mode, NOW)) {
      expect(line).not.toMatch(/\w ?[\u2014\u2013] ?\w|\w - \w/);
    }
  });

  test("names the active schedule and no other", () => {
    const time = boardSyncTimeLabel(mode);
    const otherTimes = BOARD_SYNC_MODES.filter((other) => other !== mode)
      .map((other) => boardSyncTimeLabel(other))
      .filter((label): label is string => label !== null);
    const lines = [
      heroScheduleLine(mode) ?? "",
      aboutFreshCopy(mode).before,
      aboutWeeklyCopy(mode).before,
      weeklyHeaderCopy(mode),
    ];
    for (const line of lines) {
      for (const other of otherTimes) expect(line).not.toContain(other);
    }
    if (time) {
      expect(heroScheduleLine(mode)).toBe(boardScheduleLabel(mode));
      expect(aboutFreshCopy(mode).before).toContain(time);
      expect(aboutWeeklyCopy(mode).before).toContain(time);
      expect(weeklyHeaderCopy(mode)).toContain(time);
    } else {
      expect(heroScheduleLine(mode)).toBeNull();
      expect(nextRefreshLine(mode, NOW)).toBeNull();
    }
  });
});

test("weekly next refresh names this Friday", () => {
  expect(nextRefreshLine("weekly", NOW)).toBe("Next refresh Fri, Nov 20 at 2:00 PM Pacific");
  expect(nextRefreshLine("daily", NOW)).toBe("Next refresh Fri, Nov 20 at 8:00 AM Pacific");
});
