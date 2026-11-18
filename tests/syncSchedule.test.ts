import { describe, expect, test } from "vitest";
import {
  boardScheduleLabel,
  isBoardSyncDue,
  nextBoardSyncDay,
} from "../convex/syncSchedule";

// Fri, Nov 20, 2026 is PST (UTC-8). Fri, Jul 17, 2026 is PDT (UTC-7).
const utc = (iso: string) => Date.parse(iso);
const FRI_PST_1300 = utc("2026-11-20T21:00:00Z"); // 1:00 PM PST
const FRI_PST_1400 = utc("2026-11-20T22:00:00Z"); // 2:00 PM PST
const FRI_PST_1500 = utc("2026-11-20T23:00:00Z"); // 3:00 PM PST
const FRI_PDT_1400 = utc("2026-07-17T21:00:00Z"); // 2:00 PM PDT
const FRI_PDT_1300 = utc("2026-07-17T20:00:00Z"); // 1:00 PM PDT
const THU_PST_1400 = utc("2026-11-19T22:00:00Z");
const SAT_PST_0900 = utc("2026-11-21T17:00:00Z"); // 9:00 AM PST
const LAST_FRIDAY = utc("2026-11-13T22:00:00Z");

describe("weekly", () => {
  test("runs Friday at 2 PM Pacific in PST and PDT", () => {
    expect(isBoardSyncDue("weekly", FRI_PST_1400, LAST_FRIDAY)).toBe(true);
    expect(isBoardSyncDue("weekly", FRI_PDT_1400, null)).toBe(true);
  });

  test("waits until the slot hour", () => {
    expect(isBoardSyncDue("weekly", FRI_PST_1300, LAST_FRIDAY)).toBe(false);
    expect(isBoardSyncDue("weekly", FRI_PDT_1300, null)).toBe(false);
  });

  test("never runs on other days, even when behind", () => {
    expect(isBoardSyncDue("weekly", THU_PST_1400, LAST_FRIDAY)).toBe(false);
    expect(isBoardSyncDue("weekly", SAT_PST_0900, LAST_FRIDAY)).toBe(false);
  });

  test("catches up later on Friday after a missed tick", () => {
    expect(isBoardSyncDue("weekly", FRI_PST_1500, LAST_FRIDAY)).toBe(true);
  });

  test("does not run twice once a pass started after the slot", () => {
    expect(isBoardSyncDue("weekly", FRI_PST_1500, FRI_PST_1400)).toBe(false);
  });

  test("a manual refresh Friday morning does not replace the slot", () => {
    const fridayMorning = utc("2026-11-20T17:00:00Z"); // 9 AM PST
    expect(isBoardSyncDue("weekly", FRI_PST_1400, fridayMorning)).toBe(true);
  });

  test("next refresh is this Friday before the slot, next Friday after", () => {
    expect(nextBoardSyncDay("weekly", THU_PST_1400)).toBe("2026-11-20");
    expect(nextBoardSyncDay("weekly", FRI_PST_1300)).toBe("2026-11-20");
    expect(nextBoardSyncDay("weekly", FRI_PST_1500)).toBe("2026-11-27");
    expect(nextBoardSyncDay("weekly", SAT_PST_0900)).toBe("2026-11-27");
  });
});

describe("daily", () => {
  test("runs every day at 8 AM Pacific", () => {
    expect(isBoardSyncDue("daily", SAT_PST_0900, FRI_PST_1400)).toBe(true);
    expect(isBoardSyncDue("daily", THU_PST_1400, null)).toBe(true);
  });

  test("waits for 8 AM and does not run twice", () => {
    const sevenAm = utc("2026-11-21T15:00:00Z");
    expect(isBoardSyncDue("daily", sevenAm, FRI_PST_1400)).toBe(false);
    expect(isBoardSyncDue("daily", SAT_PST_0900 + 3_600_000, SAT_PST_0900)).toBe(false);
  });

  test("next refresh is today before 8 AM, tomorrow after", () => {
    expect(nextBoardSyncDay("daily", utc("2026-11-21T15:00:00Z"))).toBe("2026-11-21");
    expect(nextBoardSyncDay("daily", SAT_PST_0900)).toBe("2026-11-22");
  });
});

describe("off", () => {
  test("never runs and has no next day or label", () => {
    expect(isBoardSyncDue("off", FRI_PST_1400, null)).toBe(false);
    expect(nextBoardSyncDay("off", FRI_PST_1400)).toBeNull();
    expect(boardScheduleLabel("off")).toBeNull();
  });
});

test("labels name the slot time", () => {
  expect(boardScheduleLabel("weekly")).toBe("Fridays at 2:00 PM Pacific");
  expect(boardScheduleLabel("daily")).toBe("Daily at 8:00 AM Pacific");
});
