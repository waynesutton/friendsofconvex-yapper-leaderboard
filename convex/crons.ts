import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Hourly check for the automatic board refresh. Cron strings are UTC only,
// so the admin schedule (weekly on Fridays at 2:00 PM Pacific by default,
// daily at 8:00 AM Pacific, or paused) lives in xAutomationSettings and the
// tick reads Pacific time itself, DST included. Ticks that are not due
// return before any X request. The minute must match TICK_MINUTE in
// syncSchedule.ts so the labels print the real start time. It runs at :00 so
// the Friday refresh lands at 2:00 PM sharp; not due ticks are one read.
// Docs: https://docs.convex.dev/scheduling/cron-jobs
crons.cron(
  "refresh Friends of Convex X metrics",
  // eslint-disable-next-line @convex-dev/no-top-of-hour-crons
  "0 * * * *",
  internal.xAutomation.boardSyncTick,
  {},
);

// Close gift dispatches whose links passed the seven day cap so DM gift
// links stop working without waiting for someone to open them. The reveal
// mutations also enforce expiry with server time; this keeps the admin
// Dispatches log honest.
crons.interval(
  "expire gift links",
  { hours: 1 },
  internal.gifts.expireGiftLinks,
  {},
);

// Hourly check for the admin mention queue. Cron schedules are fixed in code,
// so the admin chosen interval (1, 4, or 6 hours, default 6) lives in
// mentionScanState and the on/off switch (off by default) in
// xAutomationSettings. Runs that are off or not due return before any X
// request. since_id keeps each real scan to posts since the last one.
crons.cron(
  "scan @convex mentions",
  "41 * * * *",
  internal.mentionQueue.scanScheduled,
  {},
);

// Drop mention queue people whose mentions aged out of the 30 day window,
// then prune stored mention posts past 35 days.
crons.cron(
  "recount mention queue window",
  "23 11 * * *",
  internal.mentionQueue.recountWindow,
  { cursor: null },
);

export default crons;
