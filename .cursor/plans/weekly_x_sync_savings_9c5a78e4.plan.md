---
name: Weekly X sync savings
overview: Move the automatic board refresh from daily to Fridays at 1:17 PM Pacific with an admin Weekly / Daily / Paused switch, pause mention scans by default on the next deploy, and ship the X sync fixes from the usage report. Estimated X spend drops from about $2,240 to about $325 per 30 days at list prices.
todos:
  - id: prd
    content: Write prds/weekly-sync-and-x-savings.md and add the work to task.md under To Do
    status: completed
  - id: schedule-module
    content: Add convex/syncSchedule.ts (modes, Pacific clock, isBoardSyncDue, boardScheduleLabel) with tests/syncSchedule.test.ts
    status: completed
  - id: automation-settings
    content: Add xAutomationSettings table and convex/xAutomation.ts (getSchedule, getSettings, setBoardSync, boardSyncTick); swap the daily cron for the hourly tick
    status: completed
  - id: mention-pause
    content: Read mention scan on/off from xAutomationSettings (default paused), keep setScanSettings signature, let Scan now run while paused
    status: completed
  - id: x-api-client
    content: Add convex/xApi.ts with one requestX (429 wait and retry), batched user lookups; point xSync, imports, mentionQueue, admins at it
    status: completed
  - id: sync-by-id
    content: Carry xUserId on sync targets, resolve users per batch by ID, halt on rate limit with a 16 minute retry
    status: completed
  - id: text-cut
    content: Add truncateText by code point in xSyncParsing.ts and use it for mention and Convex post text
    status: completed
  - id: approve-sync
    content: Schedule refreshOneInternal when a join request is approved
    status: completed
  - id: admin-ui
    content: Add SyncSchedulePanel, rename Sync everyone to Refresh all boards with cost confirm, update MentionQueuePanel, WeeklyAdminPanel, and AdminDocsPage copy
    status: completed
  - id: public-copy
    content: Add src/lib/scheduleCopy.ts and use it for every public schedule string in Leaderboard (hero meta, freshness chip and tooltip, kicker, day navigator, four notices), AboutPage (04, 05, 07, 08), and WeeklyBoards; no admin wording
    status: pending
  - id: copy-guard
    content: Add tests/scheduleCopy.test.ts (each mode names the right schedule, no admin terms) and check home, About, and Weekly in the browser for all three modes
    status: pending
  - id: readme
    content: Update README.md (intro, feature list, new X usage and schedule section, scripts and routes tables, group import note)
    status: pending
  - id: verify
    content: Extend existing tests, run npm run check and npx convex dev --once
    status: completed
  - id: docs-sync
    content: Update task.md, changelog.md, files.md, add a lessons.md line, print the commit message
    status: completed
isProject: false
---

# Weekly X sync and usage savings

## What you get

- Automatic refresh runs Fridays at 1:17 PM Pacific and feeds the weekly top 10. That wiring already exists: a finished Friday pass calls `captureAll`, then `captureBoardWeek`.
- Admin switch: Weekly (default), Daily at 8:17 AM Pacific, or Paused.
- One admin button refreshes every board and group on demand. It already exists as Sync everyone in [src/components/AdminPanel.tsx](src/components/AdminPanel.tsx); Yappers, Convex mentions, and every group read the same profiles, so one pass covers all of them. Group Rescan stays for cheap targeted refreshes.
- Mention scans are paused by default after the next deploy, with no migration or manual step.
- Public site copy follows the active schedule instead of hardcoded text, with no admin info on public pages.
- README updated for the new schedule and X usage.

## Cost, at X list prices (estimates)

- Today: about $75 per day, $2,240 per 30 days.
- Weekly mode: one pass is about 14,350 post reads plus 309 user reads, about $75. Roughly $325 per 30 days, about 85% less.
- Weekly mode also removes the reread problem, since each post is read once. The per post storage fix from the report is not needed.
- Each press of the manual refresh button costs about one full pass, about $75. Pressing it daily brings back the old bill. The button gets a two click confirm that shows the estimate.
- Mention scans paused: $0.

## How the schedule works

Convex cron strings are fixed UTC, so the admin setting lives in the database and an hourly tick decides. This is the same pattern the mention scan cron already uses.

```mermaid
flowchart LR
  cronTick["Cron 17 * * * *"] --> tick[boardSyncTick mutation]
  tick --> settings[xAutomationSettings]
  tick --> due{isBoardSyncDue}
  due -->|yes| pass[refreshAllScheduled]
  due -->|no| stop[Return, zero X calls]
  pass --> finish[syncRuns.finish]
  finish --> capture[boardRankings.captureAll]
  capture -->|Friday| weekly[weeklyTops.captureBoardWeek]
```

- The tick checks Pacific time with `Intl`, so 1:17 PM and 8:17 AM hold in both PST and PDT. Today the site says 8:17 AM but the cron fires at 7:17 AM in winter; this fixes that too.
- Catch up rule: due when the Pacific hour has passed and no pass has started since, so one missed tick does not skip a week.

## Backend changes

- New [convex/syncSchedule.ts](convex/syncSchedule.ts), no imports, shared by server, client, and tests like `rankingDays.ts`. One source for the schedule and its label, per the rule in [prds/lessons.md](prds/lessons.md).

```ts
export type BoardSyncMode = "weekly" | "daily" | "off";
export const DEFAULT_BOARD_SYNC: BoardSyncMode = "weekly";
export function isBoardSyncDue(
  mode: BoardSyncMode,
  now: number,
  lastRunStartedAt: number | null
): boolean;
export function boardScheduleLabel(mode: BoardSyncMode): string | null; // "Fridays at 1:17 PM Pacific", null when paused
export function nextBoardSyncDay(mode: BoardSyncMode, now: number): string | null; // Pacific day key
```

- [convex/schema.ts](convex/schema.ts): new singleton table `xAutomationSettings` with `key`, `boardSync`, `mentionScan`, `updatedAt`, index `by_key`. A missing doc means weekly plus mention scans off, which is what makes the next deploy paused by default. `mentionScanState.enabled` stays in the schema as an unread legacy field so existing docs validate.
- New [convex/xAutomation.ts](convex/xAutomation.ts): `getSchedule` (public, returns only the mode), `getSettings` and `setBoardSync` (admin), `boardSyncTick` (internal mutation).
- [convex/crons.ts](convex/crons.ts): replace the `17 15 * * *` daily job with the hourly tick. Mention and gift crons stay.
- [convex/mentionQueue.ts](convex/mentionQueue.ts): read on/off from `xAutomationSettings`; `setScanSettings` keeps its signature. Scan now works when automatic scans are paused, so admins keep manual control.
- New [convex/xApi.ts](convex/xApi.ts): one `requestX` for every caller (today `xSync.ts` and `imports.ts` each have a copy), plus batched user lookups. On a 429 it reads `x-rate-limit-reset`, waits and retries once when the reset is under 90 seconds, otherwise throws a rate limit error.
- [convex/xSync.ts](convex/xSync.ts), [convex/profiles.ts](convex/profiles.ts), [convex/groups.ts](convex/groups.ts), [convex/validators.ts](convex/validators.ts): sync targets carry `xUserId`. Each batch of 25 resolves users with one `GET /2/users?ids=` call, falling back to `GET /2/users/by?usernames=` for profiles that never synced. Ends the 429s on the newest members and heals renamed handles. A rate limit error halts the pass the same way a spend cap does.
- [convex/syncRuns.ts](convex/syncRuns.ts): halt retry waits 16 minutes for a rate limit, 2 hours for a spend cap.
- [convex/xSyncParsing.ts](convex/xSyncParsing.ts): `truncateText(text, limit)` cuts by code point. Used for mention post text and stored Convex post text, the cut that stalls the mention scan.
- [convex/profiles.ts](convex/profiles.ts) `reviewMembership`: approving a join request schedules `refreshOneInternal`, so new members do not sit on Awaiting X until Friday.

## Admin UI (admin pages only)

- New `src/components/SyncSchedulePanel.tsx`, rendered in [src/components/AdminPanel.tsx](src/components/AdminPanel.tsx) after `BoardSettings`, built from the existing `board-column-settings` fieldset styles. Three radios with a cost hint per mode, and a status line linking to the Mention queue.
- [src/components/AdminPanel.tsx](src/components/AdminPanel.tsx): Sync everyone becomes Refresh all boards with the existing arm then confirm pattern and the cost estimate. Same place, same action. The Integration status line that says "Retries every 2 hours, or press Sync everyone" picks up the new button name and the real retry wait.
- [src/components/MentionQueuePanel.tsx](src/components/MentionQueuePanel.tsx): paused copy, Scan now enabled while paused.
- [src/components/WeeklyAdminPanel.tsx](src/components/WeeklyAdminPanel.tsx) and [src/pages/AdminDocsPage.tsx](src/pages/AdminDocsPage.tsx): "morning refresh" becomes the active schedule.
- Costs, the schedule switch, the manual refresh, spend caps, and env var names appear here and in the README. Nowhere else.

## Public site copy (no admin info)

Rule: public pages say when the board refreshes and what the numbers cover. They never mention admins, manual refreshes, the schedule switch, costs, spend caps, or env vars.

All schedule wording moves to one new file, `src/lib/scheduleCopy.ts`, fed by the public `xAutomation.getSchedule` query (mode only). Every string below reads from it, so a mode change in admin rewrites the whole public site live. Until the query loads, schedule lines render nothing, so no wrong schedule flashes.

[src/components/Leaderboard.tsx](src/components/Leaderboard.tsx)

- Hero meta, today hardcoded "Daily at 8:17 AM Pacific": "Fridays at 1:17 PM Pacific" in weekly, "Daily at 8:17 AM Pacific" in daily, hidden when paused.
- Freshness chip, today "Updated 8h ago" and "Updated 4d ago" after a day: stays "Updated 8h ago" under 24 hours, then switches to the date, "Updated Fri, Nov 13". A weekly board should not look stale or broken on a Wednesday. Change is in `relativeSyncTime` in [src/components/formatters.ts](src/components/formatters.ts).
- Chip tooltip: the exact time, plus "Next refresh Fri, Nov 20 at 1:17 PM Pacific" from `nextBoardSyncDay`. No next line when paused.
- Kicker, today "This week's board · Last 7 days": "Latest board · 7 days ending Fri, Nov 13". The window is measured from the refresh, so "last 7 days" is wrong by Thursday in weekly mode.
- Day navigator, today "Today · Tue, Nov 17": "Latest · Fri, Nov 13", the Pacific day of the last finished refresh. The saved copy of that same day is dropped from the arrows; today the code drops "today", which would show last Friday twice in weekly mode. Arrow labels become "Previous saved ranking", "Next saved ranking", and "Back to the latest board".
- Four notices lose their admin wording:
  - No X key, today names `X_BEARER_TOKEN`: "Numbers are on the way. This board is not connected to X yet."
  - First refresh pending, today "after the daily refresh or an admin sync": "Numbers arrive with the first refresh."
  - Refresh failed, today prints the raw X error such as the spend cap message and "retries every 2 hours": "Showing numbers from Nov 13, 1:17 PM PST. The latest refresh did not finish, and the board will try again."
  - Unscanned rows, today "Run a rescan from the admin page": "Some rows have not been checked for Convex mentions yet. They fill in on the next refresh."
  - The full error text stays on `/admin` in the Integration status panel, where it already shows.

[src/pages/AboutPage.tsx](src/pages/AboutPage.tsx)

- 04 Convex keeps it fresh, weekly: "Convex refreshes the board every Friday at 1:17 PM Pacific. Numbers hold until the next Friday, so a count can sit up to a week behind live X, and everyone gets a new shot at moving up each week. Every active profile is refreshed in the same run, in join order, no matter how big the board gets. The seven day window is measured from that run. That run is a Convex cron job. After each run the board saves that ranking, so the arrows next to the date show where everyone stood the week before."
- 04 daily keeps the current paragraph with the schedule from the shared label. 04 paused says the date beside the board shows when numbers were last read, with no schedule promise.
- 05 Want to join: "Sign in with X and ask to join. Requests are reviewed, and approved friends show up on the board right away." True once approval triggers a sync.
- 07 Groups: "same daily sync" becomes "same refresh". The mute sentence drops "An admin can" and reads "A person can be muted in one group."
- 08 The weekly top 10: "Every Friday, right after the 1:17 PM Pacific refresh, each board's top 10 for the week is saved on the weekly page. It is the same ranking the board shows after that refresh, so it covers the seven days before it. Weeks stay up for good, and each board gets its own card to share on X."

[src/components/WeeklyBoards.tsx](src/components/WeeklyBoards.tsx)

- Header: "Each board's top 10 over the last 7 days, frozen every Friday after the 1:17 PM Pacific refresh. Every week stays here."
- Empty state: "The first one is saved after the Friday refresh. The live board shows the latest numbers."

Checked and already correct: `/llms.txt`, `sitemap.md`, and share cards print dates from stored timestamps, [agent-ready.config.json](agent-ready.config.json) says "saved each Friday", and [index.html](index.html), the join page, legend pages, and the profile peek carry no schedule text.

All new copy follows the write rules: short sentences, no emojis, no dashes between words.

## README

[README.md](README.md) is for developers, so admin detail belongs here.

- Intro line 7: "when the daily sync runs" becomes "when the board refreshes".
- Feature list: the daily cron bullet becomes the Friday 1:17 PM Pacific refresh with the Weekly, Daily, Paused switch. The weekly top 10 bullet names the Friday refresh.
- New section, X usage and schedule: the three modes and the default, mention scans paused by default, what one full pass reads and its rough list price, the hourly tick pattern, and `npx convex env remove X_BEARER_TOKEN` for a dev deployment that should stay off X.
- Scripts table: test row lists the new schedule and copy tests. Routes table: `/admin` gains the refresh schedule.
- Group import note: "picked up by the next metrics sync" names the Friday refresh or a group Rescan.

## Tests and verification

- New `tests/syncSchedule.test.ts`: due logic for each mode, PST and PDT, catch up, no double run, next refresh day.
- New `tests/scheduleCopy.test.ts`: every mode's public strings name the schedule from `boardScheduleLabel`, and none contain admin, sync button, spend cap, or env var wording. This keeps the no admin info rule from regressing.
- Extend `tests/xSyncParsing.test.ts`, `tests/mentionQueue.test.ts`, `tests/syncRuns.test.ts`, `tests/profilesListForSync.test.ts`.
- `npm run check`, then `npx convex dev --once`.
- Browser pass on the local site: home, About, and Weekly, once per mode, flipping the admin switch on dev. This needs no X key, so it works after you remove the dev token.
- I will not deploy, commit, or push.

## Order matters for the dev key

The mention scan fix is a strong inference from the dev error, not yet proven against X. One Scan now on dev after the fix proves it, and costs about $4 at most. If you remove the dev key first, the first proof is on production. Your call; the command is `npx convex env remove X_BEARER_TOKEN`.

## Not in this plan, worth a decision later

- Heavy posters: the top 25 accounts are 55% of post reads. Excluding replies or lowering the page cap changes what the board counts.
- Set the spend cap in the X developer console near the new monthly number as a hard backstop.
- Saved ranking history keeps 7 days, so in weekly mode the arrows reach back one Friday. Raising it to 28 days would show a month of Fridays.
- `profiles.getSyncHealth` is public and still returns the raw X error string. The page stops printing it, but the query could move that field behind the admin check.
- Bulk imports still wait for the next refresh or a group Rescan.
