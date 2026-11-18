import { v } from "convex/values";
import { internal } from "./_generated/api";
import {
  internalMutation,
  mutation,
  type MutationCtx,
  query,
  type QueryCtx,
} from "./_generated/server";
import { requireAdmin } from "./authz";
import { readSyncRun } from "./syncRuns";
import { type BoardSyncMode, DEFAULT_BOARD_SYNC, isBoardSyncDue } from "./syncSchedule";

// Admin controls for automatic X usage: when the board refreshes on its own,
// and whether the mention scan runs. Cron strings are fixed UTC, so the
// choice lives here and an hourly tick decides.

const KEY = "x";

export const boardSyncModeValidator = v.union(
  v.literal("weekly"),
  v.literal("daily"),
  v.literal("off"),
);

export type XAutomation = { boardSync: BoardSyncMode; mentionScan: boolean };

// Missing doc: weekly refresh, mention scans paused.
export async function readAutomation(ctx: Pick<QueryCtx, "db">): Promise<XAutomation> {
  const settings = await ctx.db
    .query("xAutomationSettings")
    .withIndex("by_key", (q) => q.eq("key", KEY))
    .unique();
  return {
    boardSync: settings?.boardSync ?? DEFAULT_BOARD_SYNC,
    mentionScan: settings?.mentionScan ?? false,
  };
}

export async function writeAutomation(
  ctx: Pick<MutationCtx, "db">,
  patch: Partial<XAutomation>,
): Promise<void> {
  const now = Date.now();
  const settings = await ctx.db
    .query("xAutomationSettings")
    .withIndex("by_key", (q) => q.eq("key", KEY))
    .unique();
  if (settings) {
    await ctx.db.patch("xAutomationSettings", settings._id, { ...patch, updatedAt: now });
    return;
  }
  await ctx.db.insert("xAutomationSettings", {
    key: KEY,
    ...(await readAutomation(ctx)),
    ...patch,
    updatedAt: now,
  });
}

// Public: the schedule mode only, so the site can describe when numbers
// refresh. Nothing else about X usage leaves the admin pages.
export const getSchedule = query({
  args: {},
  returns: v.object({ boardSync: boardSyncModeValidator }),
  handler: async (ctx) => ({ boardSync: (await readAutomation(ctx)).boardSync }),
});

export const getSettings = query({
  args: {},
  returns: v.object({ boardSync: boardSyncModeValidator, mentionScan: v.boolean() }),
  handler: async (ctx) => {
    await requireAdmin(ctx);
    return await readAutomation(ctx);
  },
});

export const setBoardSync = mutation({
  args: { boardSync: boardSyncModeValidator },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    await writeAutomation(ctx, { boardSync: args.boardSync });
    return null;
  },
});

// Hourly cron. Not due, paused, or no X key returns before any X request.
export const boardSyncTick = internalMutation({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) => {
    if (!process.env.X_BEARER_TOKEN) return false;
    const { boardSync } = await readAutomation(ctx);
    const run = await readSyncRun(ctx);
    if (!isBoardSyncDue(boardSync, Date.now(), run?.runStartedAt ?? null)) return false;
    await ctx.scheduler.runAfter(0, internal.xSync.refreshAllScheduled, {});
    return true;
  },
});
