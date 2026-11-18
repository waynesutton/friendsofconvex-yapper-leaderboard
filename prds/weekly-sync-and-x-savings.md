# Weekly X sync and usage savings

Created: 2026-11-18 06:24 UTC
Last Updated: 2026-11-18 06:24 UTC
Status: Done (not deployed)

## Problem

The board reads every active profile from X once a day. At X list prices that is about $75 a day, roughly $2,240 per 30 days. The hourly mention scan adds more, and on dev it has been stuck since Oct 31 on an invalid JSON error. The newest members fail with 429s on every pass because the username lookup runs out of budget at the tail of the run. Public copy hardcodes "Daily at 8:17 AM Pacific" in several places and leaks admin details (env var names, admin sync, rescan from the admin page, raw X errors).

## Root causes

- Cost: a full pass every day rereads the same posts six more times a week.
- Mention scan stall: `text.slice(0, 200)` can split a UTF-16 surrogate pair. Convex rejects the lone surrogate as invalid JSON, so the scan never advances its cursor. Strong inference from the dev error ("unexpected end of hex escape"), not yet proven against X.
- 429 tail: one `GET /2/users/by/username/:username` call per profile, 300 per 15 minutes, with no retry.
- Copy: the schedule is repeated as literal text in components instead of coming from one source.

## Proposed solution

- New `convex/syncSchedule.ts` with modes `weekly` (default, Fridays 2:00 PM Pacific), `daily` (8:00 AM Pacific), and `off`. Pure functions decide when a pass is due in Pacific time and build the schedule label. Shared by server, client, and tests.
- New singleton table `xAutomationSettings` (`boardSync`, `mentionScan`). A missing doc means weekly plus mention scans off, so the next deploy is paused by default with no migration.
- `crons.ts` swaps the fixed UTC daily job for an hourly tick (`0 * * * *`) that reads the setting and starts `refreshAllScheduled` only when due. This also fixes the PST drift (the old cron fired at 7:17 AM in winter).
- Mention scans read on/off from the new table. Scan now still works while paused.
- New `convex/xApi.ts`: one `requestX` with 429 handling (wait and retry once if the reset is under 90 seconds, otherwise throw a rate limit error), and batched user lookups by ID with a username fallback.
- Sync targets carry `xUserId`. Each batch of 25 resolves users in one call. A rate limit error halts the pass and retries after 16 minutes; a spend cap still waits 2 hours.
- `truncateText` cuts by code point for stored post text.
- Approving a join request schedules a single profile sync.
- Admin: new schedule panel, Sync everyone becomes Refresh all boards with a cost confirm.
- Public copy: all schedule strings come from `src/lib/scheduleCopy.ts`. No admin details on public pages.

## Files to change

- `convex/syncSchedule.ts` (new), `convex/xAutomation.ts` (new), `convex/xApi.ts` (new)
- `convex/schema.ts`, `convex/crons.ts`, `convex/mentionQueue.ts`, `convex/xSync.ts`, `convex/imports.ts`, `convex/admins.ts`, `convex/profiles.ts`, `convex/groups.ts`, `convex/validators.ts`, `convex/syncRuns.ts`, `convex/xSyncParsing.ts`
- `src/lib/scheduleCopy.ts` (new), `src/components/SyncSchedulePanel.tsx` (new)
- `src/components/AdminPanel.tsx`, `src/components/MentionQueuePanel.tsx`, `src/components/WeeklyAdminPanel.tsx`, `src/pages/AdminDocsPage.tsx`
- `src/components/Leaderboard.tsx`, `src/components/formatters.ts`, `src/pages/AboutPage.tsx`, `src/components/WeeklyBoards.tsx`
- `README.md`
- Tests: `tests/syncSchedule.test.ts` (new), `tests/scheduleCopy.test.ts` (new), plus existing sync, mention, and parsing tests

## Edge cases

- Catch up: a pass is due when the scheduled Pacific time has passed today (or this Friday) and no pass has started since then. One missed tick does not skip a week, and a second tick in the same hour does not double run.
- A pass already running blocks the tick (existing `syncRuns.begin` guard).
- Paused mode never starts a pass. Manual refresh and group Rescan still work.
- Profiles without a stored `xUserId` fall back to the username lookup.
- A renamed handle heals on the next pass because the ID lookup returns the new username.

## Verification

- `npm run check` (types, lint, tests) and `npx convex dev --once`.
- Browser pass on home, About, and Weekly for each mode on dev.

## Task completion log

- 2026-11-18 06:24 UTC PRD written.
- 2026-11-18 06:40 UTC Built. `npm run check` passes (128 tests), `npx convex dev --once` succeeds, and home, About, and Weekly read correctly in the browser on Weekly mode. Not deployed.
- 2026-11-18 06:50 UTC Moved the weekly slot to Fridays at 2:00 PM Pacific and the tick to minute 0 (`0 * * * *`), so Daily now reads 8:00 AM Pacific. The weekly top 10 still freezes when Friday's pass finishes.
