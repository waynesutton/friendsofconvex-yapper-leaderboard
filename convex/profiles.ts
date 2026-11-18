import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { getXViewer, isAdminViewer, requireAdmin } from "./authz";
import { BOARD_MAX } from "./boardLimits";
import { readSyncRun } from "./syncRuns";
import {
  convexPostValidator,
  importEntryValidator,
  profileValidator,
  publicLeaderboardRowValidator,
  syncStatusValidator,
  syncTargetValidator,
} from "./validators";

const HANDLE_PATTERN = /^[A-Za-z0-9_]{1,50}$/;

export function normalizeHandle(value: string): string {
  const normalized = value.trim().replace(/^@+/, "").toLowerCase();
  if (!HANDLE_PATTERN.test(normalized)) {
    throw new Error(
      "Enter a valid X handle using only letters, numbers, or underscores.",
    );
  }
  return normalized;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const STREAK_LOOKBACK_WEEKS = 12;
const SNAPSHOT_HISTORY_LIMIT = 90;

type ConvexLeaderboardRow = Doc<"profiles"> & {
  convexPostCount: number;
  convexImpressions: number;
  convexEngagements: number;
  convexScanned: boolean;
  convexPostsStored: number;
  convexWeeklyChange: number | null;
  convexStreak: number;
};

// Internal row shape used while building the board. The public query maps
// these down to the projected shape before returning.
type LeaderboardRow = Doc<"profiles"> & {
  convexPostCount?: number;
  convexImpressions?: number;
  convexEngagements?: number;
  convexScanned?: boolean;
  convexPostsStored?: number;
  convexWeeklyChange?: number | null;
  convexStreak?: number;
};

// The projected row the public board receives. Raw profile docs stay server
// side; internal fields (authUserId, syncError, membership review metadata)
// never leave the deployment through this query.
export type PublicLeaderboardRow = {
  _id: Id<"profiles">;
  handle: string;
  normalizedHandle: string;
  displayName: string;
  bio: string | null;
  profileImageUrl: string | null;
  syncStatus: Doc<"profiles">["syncStatus"];
  currentImpressions: number;
  currentPosts: number;
  currentEngagements: number;
  currentFollowers: number;
  lastSyncedAt: number | null;
  addedAt: number;
  updatedAt: number;
  muted?: boolean;
  legend?: boolean;
  convexPostCount?: number;
  convexImpressions?: number;
  convexEngagements?: number;
  convexScanned?: boolean;
  convexPostsStored?: number;
  convexWeeklyChange?: number | null;
  convexStreak?: number;
};

function toPublicLeaderboardRow(
  row: LeaderboardRow,
  flags?: { muted?: boolean; legend?: boolean },
): PublicLeaderboardRow {
  return {
    _id: row._id,
    handle: row.handle,
    normalizedHandle: row.normalizedHandle,
    displayName: row.displayName,
    bio: row.bio,
    profileImageUrl: row.profileImageUrl,
    syncStatus: row.syncStatus,
    currentImpressions: row.currentImpressions,
    currentPosts: row.currentPosts,
    currentEngagements: row.currentEngagements,
    currentFollowers: row.currentFollowers,
    lastSyncedAt: row.lastSyncedAt,
    addedAt: row.addedAt,
    updatedAt: row.updatedAt,
    muted: flags?.muted,
    legend: flags?.legend,
    convexPostCount: row.convexPostCount,
    convexImpressions: row.convexImpressions,
    convexEngagements: row.convexEngagements,
    convexScanned: row.convexScanned,
    convexPostsStored: row.convexPostsStored,
    convexWeeklyChange: row.convexWeeklyChange,
    convexStreak: row.convexStreak,
  };
}

// A row has real numbers to show once any sync has succeeded. A later failed
// sync flips syncStatus to "error" but leaves the stored metrics in place, so
// the board keeps ranking and showing them instead of dropping to "Awaiting X".
export function hasSyncedMetrics(
  row: Pick<Doc<"profiles">, "syncStatus" | "lastSyncedAt">,
): boolean {
  return row.syncStatus === "synced" || row.lastSyncedAt !== null;
}

// Canonical Yappers ordering: rows with metrics first, then engagements with
// impressions, posts, and join date as tie breakers. Shared by the default
// board, group boards, and the discovery files so rankings always match.
export function compareYapperRows(
  left: Pick<
    Doc<"profiles">,
    | "syncStatus"
    | "lastSyncedAt"
    | "currentEngagements"
    | "currentImpressions"
    | "currentPosts"
    | "addedAt"
  >,
  right: Pick<
    Doc<"profiles">,
    | "syncStatus"
    | "lastSyncedAt"
    | "currentEngagements"
    | "currentImpressions"
    | "currentPosts"
    | "addedAt"
  >,
): number {
  const leftGroup = hasSyncedMetrics(left) ? 0 : 1;
  const rightGroup = hasSyncedMetrics(right) ? 0 : 1;
  return (
    leftGroup - rightGroup ||
    right.currentEngagements - left.currentEngagements ||
    right.currentImpressions - left.currentImpressions ||
    right.currentPosts - left.currentPosts ||
    left.addedAt - right.addedAt
  );
}

type ConvexTrend = {
  convexPostCount: number;
  convexImpressions: number;
  convexEngagements: number;
  convexScanned: boolean;
  convexPostsStored: number;
  convexWeeklyChange: number | null;
  convexStreak: number;
};

// Convex mention trend from a profile's snapshot history, newest first.
// Every time comparison anchors to snapshot timestamps so the result is
// deterministic. Runs at sync time; the board only falls back to it for
// profiles that have not synced since stored trends shipped.
export function computeConvexTrend(
  history: Array<Doc<"snapshots">>,
): ConvexTrend {
  const latest = history[0];
  const scanned = latest !== undefined && latest.convexPostCount !== undefined;

  // Weekly change: latest scan count minus the closest scanned snapshot at
  // least seven days older, anchored to the latest snapshot's window end.
  let weeklyChange: number | null = null;
  if (latest && scanned) {
    const prior = history.find(
      (snapshot) =>
        snapshot.windowEnd <= latest.windowEnd - WEEK_MS &&
        snapshot.convexPostCount !== undefined,
    );
    if (prior) {
      weeklyChange =
        (latest.convexPostCount ?? 0) - (prior.convexPostCount ?? 0);
    }
  }

  // Streak: consecutive seven day buckets, walking back from the latest
  // snapshot time, that contain a snapshot with at least one Convex post.
  let streak = 0;
  if (latest && scanned) {
    for (let week = 0; week < STREAK_LOOKBACK_WEEKS; week += 1) {
      const bucketEnd = latest.windowEnd - week * WEEK_MS;
      const bucket = history.filter(
        (snapshot) =>
          snapshot.windowEnd > bucketEnd - WEEK_MS &&
          snapshot.windowEnd <= bucketEnd,
      );
      if (bucket.length === 0) break;
      if (!bucket.some((snapshot) => (snapshot.convexPostCount ?? 0) >= 1)) {
        break;
      }
      streak += 1;
    }
  }

  return {
    convexPostCount: latest?.convexPostCount ?? 0,
    convexImpressions: latest?.convexImpressions ?? 0,
    convexEngagements: latest?.convexEngagements ?? 0,
    convexScanned: scanned,
    convexPostsStored: latest?.convexPosts?.length ?? 0,
    convexWeeklyChange: weeklyChange,
    convexStreak: streak,
  };
}

async function loadSnapshotHistory(
  ctx: QueryCtx,
  profileId: Id<"profiles">,
): Promise<Array<Doc<"snapshots">>> {
  return await ctx.db
    .query("snapshots")
    .withIndex("by_profile_id_and_window_end", (q) =>
      q.eq("profileId", profileId),
    )
    .order("desc")
    .take(SNAPSHOT_HISTORY_LIMIT);
}

// The trend stored on the profile at sync time mirrors the latest snapshot,
// so reading it costs nothing beyond the profile row itself.
function storedConvexTrend(profile: Doc<"profiles">): ConvexTrend | null {
  if (profile.convexStreak === undefined) return null;
  return {
    convexPostCount: profile.currentConvexPosts ?? 0,
    convexImpressions: profile.currentConvexImpressions ?? 0,
    convexEngagements: profile.currentConvexEngagements ?? 0,
    convexScanned: profile.convexScannedAt !== undefined,
    convexPostsStored: profile.convexPostsStored ?? 0,
    convexWeeklyChange: profile.convexWeeklyChange ?? null,
    convexStreak: profile.convexStreak,
  };
}

// Builds the Convex mentions ranking from the same active profile index as the
// default board. Trends come from the profile row; only profiles that have
// not synced since stored trends shipped read their snapshot history.
async function buildConvexLeaderboard(
  ctx: QueryCtx,
  limit: number,
): Promise<Array<ConvexLeaderboardRow>> {
  const profiles = await ctx.db
    .query("profiles")
    .withIndex("by_active_and_current_impressions", (q) =>
      q.eq("active", true),
    )
    .order("desc")
    .take(limit);

  const rows: Array<ConvexLeaderboardRow> = [];
  for (const profile of profiles) {
    // Legends leave every ranking, including Convex mentions.
    if (profile.legendAt !== undefined) continue;
    const trend =
      storedConvexTrend(profile) ??
      computeConvexTrend(await loadSnapshotHistory(ctx, profile._id));
    rows.push({ ...profile, ...trend });
  }

  rows.sort(
    (left, right) =>
      right.convexPostCount - left.convexPostCount ||
      right.convexImpressions - left.convexImpressions ||
      right.convexEngagements - left.convexEngagements ||
      right.currentImpressions - left.currentImpressions,
  );
  return rows;
}

export const listLeaderboard = query({
  args: {
    limit: v.optional(v.number()),
    mode: v.optional(
      v.union(
        v.literal("default"),
        v.literal("convex"),
        v.literal("legends"),
      ),
    ),
    // When set, the board only shows active members of this group, ranked
    // with the standard Yappers ordering. Takes precedence over mode.
    groupId: v.optional(v.id("groups")),
  },
  returns: v.array(publicLeaderboardRowValidator),
  handler: async (ctx, args): Promise<Array<PublicLeaderboardRow>> => {
    return await loadBoardRows(ctx, args);
  },
});

// One ranking path for every board: the public query and the board share
// snapshot both read rows through here, so a share card always matches
// what the board shows.
export async function loadBoardRows(
  ctx: QueryCtx,
  args: {
    limit?: number;
    mode?: "default" | "convex" | "legends";
    groupId?: Id<"groups">;
    // Server only: skips the internal group viewer check for jobs with no
    // signed-in viewer, like the daily ranking capture. Never exposed as a
    // public argument.
    trusted?: boolean;
  },
): Promise<Array<PublicLeaderboardRow>> {
  const limit = Math.min(Math.max(Math.floor(args.limit ?? 200), 1), BOARD_MAX);
  if (args.groupId !== undefined) {
    // Internal boards are admin only. Visitors get an empty board, which
    // the frontend never hits because listPublic hides the pill too.
    const group = await ctx.db.get("groups", args.groupId);
    if (!group) return [];
    if ((group.internal ?? false) && !args.trusted && !(await isAdminViewer(ctx))) {
      return [];
    }
    const memberships = await ctx.db
      .query("groupMemberships")
      .withIndex("by_group_and_added_at", (q) =>
        q.eq("groupId", args.groupId!),
      )
      .take(250);
    // Three sections, sorted apart so a row can never drift out of its
    // own: ranked, then muted under the divider, then legends. Legends ship
    // to the client unranked so a search can still find a group member who
    // has left the race; the board hides them until someone types.
    const ranked: Array<Doc<"profiles">> = [];
    const muted: Array<Doc<"profiles">> = [];
    const legends: Array<Doc<"profiles">> = [];
    for (const membership of memberships) {
      const profile = await ctx.db.get("profiles", membership.profileId);
      if (!profile || !profile.active) continue;
      // Legend beats muted: they are off the board for a happier reason.
      if (profile.legendAt !== undefined) {
        legends.push(profile);
      } else if (membership.muted) {
        muted.push(profile);
      } else {
        ranked.push(profile);
      }
    }
    ranked.sort(compareYapperRows);
    muted.sort(compareYapperRows);
    legends.sort((left, right) => (right.legendAt ?? 0) - (left.legendAt ?? 0));
    return [
      ...ranked.map((profile) => toPublicLeaderboardRow(profile)),
      ...muted.map((profile) => toPublicLeaderboardRow(profile, { muted: true })),
      ...legends.map((profile) => toPublicLeaderboardRow(profile, { legend: true })),
    ].slice(0, limit);
  }
  if (args.mode === "convex") {
    const rows = await buildConvexLeaderboard(ctx, limit);
    return rows.map((row) => toPublicLeaderboardRow(row));
  }
  // The Legends board: everyone who has been retired undefeated, newest
  // first. No ranks, so the order is the only story it tells.
  if (args.mode === "legends") {
    const legends = await ctx.db
      .query("profiles")
      .withIndex("by_active_and_current_impressions", (q) =>
        q.eq("active", true),
      )
      .take(BOARD_MAX);
    return legends
      .filter((profile) => profile.legendAt !== undefined)
      .sort((left, right) => (right.legendAt ?? 0) - (left.legendAt ?? 0))
      .slice(0, limit)
      .map((profile) => toPublicLeaderboardRow(profile, { legend: true }));
  }
  const profiles = await ctx.db
    .query("profiles")
    .withIndex("by_active_and_current_impressions", (q) =>
      q.eq("active", true),
    )
    .order("desc")
    .take(limit);
  // Canonical Yappers rank is engagement, not impressions. The frontend
  // assigns rank numbers and top 3 badges from this array's order, so the
  // sort here is what keeps badges correct after every sync or import.
  // Profiles awaiting their first X sync sort after rows with real metrics.
  profiles.sort(compareYapperRows);
  return profiles
    .filter((profile) => profile.legendAt === undefined)
    .map((profile) => toPublicLeaderboardRow(profile));
}

// Stored Convex posts from a profile's latest snapshot, loaded on row expand
// so the main leaderboard payload stays small.
export const getConvexPosts = query({
  args: { profileId: v.id("profiles") },
  returns: v.union(
    v.object({
      scanned: v.boolean(),
      posts: v.array(convexPostValidator),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const profile = await ctx.db.get("profiles", args.profileId);
    if (!profile || !profile.active) return null;
    const latest = await ctx.db
      .query("snapshots")
      .withIndex("by_profile_id_and_window_end", (q) =>
        q.eq("profileId", args.profileId),
      )
      .order("desc")
      .first();
    if (!latest || latest.convexPostCount === undefined) {
      return { scanned: false, posts: [] };
    }
    return { scanned: true, posts: latest.convexPosts ?? [] };
  },
});

// Feeds the Slack digest with the same ranking the board shows.
export const listTopConvexYappers = internalQuery({
  args: { limit: v.number() },
  returns: v.array(
    v.object({
      handle: v.string(),
      displayName: v.string(),
      convexPostCount: v.number(),
      totalPosts: v.number(),
      convexImpressions: v.number(),
      convexStreak: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(Math.floor(args.limit), 1), 25);
    const rows = await buildConvexLeaderboard(ctx, BOARD_MAX);
    return rows.slice(0, limit).map((row) => ({
      handle: row.handle,
      displayName: row.displayName,
      convexPostCount: row.convexPostCount,
      totalPosts: row.currentPosts,
      convexImpressions: row.convexImpressions,
      convexStreak: row.convexStreak,
    }));
  },
});

export const listAdmin = query({
  args: { limit: v.optional(v.number()) },
  returns: v.array(profileValidator),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 200), 1), BOARD_MAX);
    const [recent, pending] = await Promise.all([
      ctx.db.query("profiles").withIndex("by_added_at").order("desc").take(limit),
      // A re-request keeps the profile's original addedAt, so pending rows
      // are read on their own and can never fall past the row cap.
      ctx.db
        .query("profiles")
        .withIndex("by_membership_status_and_added_at", (q) =>
          q.eq("membershipStatus", "pending"),
        )
        .take(100),
    ]);
    const seen = new Set(recent.map((profile) => profile._id));
    return [...recent, ...pending.filter((profile) => !seen.has(profile._id))];
  },
});

export const getSetupStatus = query({
  args: {},
  returns: v.object({
    xApiConfigured: v.boolean(),
    authEnabled: v.boolean(),
    adminAllowlistConfigured: v.boolean(),
    adminMode: v.literal("convex-auth"),
  }),
  handler: async (ctx) => {
    await requireAdmin(ctx);
    return {
      xApiConfigured: Boolean(process.env.X_BEARER_TOKEN),
      authEnabled: Boolean(
        process.env.AUTH_TWITTER_ID && process.env.AUTH_TWITTER_SECRET,
      ),
      adminAllowlistConfigured: Boolean(process.env.ADMIN_X_USER_IDS),
      adminMode: "convex-auth" as const,
    };
  },
});

// Public board health so the banner can say what is really wrong: no key,
// X rejecting requests (spend cap, bad token), or the first sync not run yet.
// Only aggregate counts plus the most common X API error message leave the
// deployment; no per person syncError, handle, or identity data.
export const getSyncHealth = query({
  args: {},
  returns: v.object({
    xApiConfigured: v.boolean(),
    activeCount: v.number(),
    syncedCount: v.number(),
    failedCount: v.number(),
    neverSyncedCount: v.number(),
    lastError: v.union(v.string(), v.null()),
    // Start of the last full pass that reached every active profile. Null
    // before the first tracked pass, so the board falls back to row times.
    boardSyncedAt: v.union(v.number(), v.null()),
    // Set while the newest full pass is stopped by X (spend cap). Rows it did
    // not reach still say synced, so this is the only honest signal.
    haltedAt: v.union(v.number(), v.null()),
    haltedReason: v.union(v.string(), v.null()),
  }),
  handler: async (ctx) => {
    const [profiles, run] = await Promise.all([
      ctx.db
        .query("profiles")
        .withIndex("by_active_and_current_impressions", (q) =>
          q.eq("active", true),
        )
        .take(BOARD_MAX),
      readSyncRun(ctx),
    ]);
    let syncedCount = 0;
    let failedCount = 0;
    let neverSyncedCount = 0;
    const errorCounts: Record<string, number> = {};
    for (const profile of profiles) {
      if (profile.syncStatus === "synced") syncedCount += 1;
      if (profile.syncStatus === "error") {
        failedCount += 1;
        if (profile.syncError) {
          errorCounts[profile.syncError] =
            (errorCounts[profile.syncError] ?? 0) + 1;
        }
      }
      if (profile.lastSyncedAt === null) neverSyncedCount += 1;
    }
    // The message most rows share is the one worth surfacing; a single
    // renamed handle should not become the board wide headline.
    let lastError: string | null = null;
    let lastErrorCount = 0;
    for (const [message, count] of Object.entries(errorCounts)) {
      if (count > lastErrorCount) {
        lastError = message;
        lastErrorCount = count;
      }
    }
    return {
      xApiConfigured: Boolean(process.env.X_BEARER_TOKEN),
      activeCount: profiles.length,
      syncedCount,
      failedCount,
      neverSyncedCount,
      lastError,
      boardSyncedAt: run?.lastFinishedRunStartedAt ?? null,
      haltedAt: run?.haltedAt ?? null,
      haltedReason: run?.haltedReason ?? null,
    };
  },
});

export const add = mutation({
  args: { handle: v.string() },
  returns: v.object({
    profileId: v.id("profiles"),
    created: v.boolean(),
  }),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const normalizedHandle = normalizeHandle(args.handle);
    const existing = await ctx.db
      .query("profiles")
      .withIndex("by_normalized_handle", (q) =>
        q.eq("normalizedHandle", normalizedHandle),
      )
      .unique();

    if (existing) {
      if (!existing.active) {
        await ctx.db.patch("profiles", existing._id, {
          active: true,
          syncError: null,
          updatedAt: Date.now(),
        });
      }
      return { profileId: existing._id, created: false };
    }

    const now = Date.now();
    const profileId = await ctx.db.insert("profiles", {
      handle: normalizedHandle,
      normalizedHandle,
      displayName: `@${normalizedHandle}`,
      bio: null,
      profileImageUrl: null,
      xUserId: null,
      active: true,
      syncStatus: "pending",
      syncError: null,
      currentImpressions: 0,
      currentPosts: 0,
      currentEngagements: 0,
      currentFollowers: 0,
      lastSyncedAt: null,
      addedAt: now,
      updatedAt: now,
      membershipStatus: "approved",
      source: "manual",
      reviewedAt: now,
    });

    return { profileId, created: true };
  },
});

export const setActive = mutation({
  args: {
    profileId: v.id("profiles"),
    active: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    await ctx.db.patch("profiles", args.profileId, {
      active: args.active,
      updatedAt: Date.now(),
    });
    return null;
  },
});

const LEGEND_NOTE_LIMIT = 400;

// Legend status: an undefeated champion leaves every ranking and gets a public
// page at /legends/<handle>. Different from Archive, which hides someone
// completely. A legend stays visible, just out of the race.
export const setLegend = mutation({
  args: {
    profileId: v.id("profiles"),
    legend: v.boolean(),
    note: v.optional(v.string()),
  },
  returns: v.object({
    legend: v.boolean(),
    handle: v.string(),
    pagePath: v.string(),
  }),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const profile = await ctx.db.get("profiles", args.profileId);
    if (!profile) throw new Error("Profile not found.");

    if (args.legend) {
      const note = args.note?.trim().slice(0, LEGEND_NOTE_LIMIT);
      await ctx.db.patch("profiles", args.profileId, {
        // Keep the original date when only the note changes.
        legendAt: profile.legendAt ?? Date.now(),
        legendNote: note || undefined,
        updatedAt: Date.now(),
      });
    } else {
      await ctx.db.patch("profiles", args.profileId, {
        legendAt: undefined,
        legendNote: undefined,
        updatedAt: Date.now(),
      });
    }

    return {
      legend: args.legend,
      handle: profile.handle,
      pagePath: `/legends/${profile.normalizedHandle}`,
    };
  },
});

// Public legend page data. Returns null unless the handle belongs to an
// active legend, so the page never leaks archived people. Only the career
// numbers ship: engagements and impressions are the race metrics, and this
// page is the opposite of a race.
export const getLegend = query({
  args: { handle: v.string() },
  returns: v.union(
    v.object({
      handle: v.string(),
      displayName: v.string(),
      bio: v.union(v.string(), v.null()),
      profileImageUrl: v.union(v.string(), v.null()),
      legendAt: v.number(),
      legendNote: v.union(v.string(), v.null()),
      currentPosts: v.number(),
      currentFollowers: v.number(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const normalizedHandle = args.handle
      .trim()
      .replace(/^@+/, "")
      .toLowerCase();
    if (!normalizedHandle) return null;
    const profile = await ctx.db
      .query("profiles")
      .withIndex("by_normalized_handle", (q) =>
        q.eq("normalizedHandle", normalizedHandle),
      )
      .unique();
    if (!profile || !profile.active || profile.legendAt === undefined) {
      return null;
    }
    return {
      handle: profile.handle,
      displayName: profile.displayName,
      bio: profile.bio,
      profileImageUrl: profile.profileImageUrl,
      legendAt: profile.legendAt,
      legendNote: profile.legendNote ?? null,
      currentPosts: profile.currentPosts,
      currentFollowers: profile.currentFollowers,
    };
  },
});

// Permanently deletes a profile and its snapshot history. Gift ledger rows
// keep their own copies of the handle and display name, so gift history
// survives the removal. Idempotent: removing an already deleted profile is
// a no-op.
export const remove = mutation({
  args: { profileId: v.id("profiles") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const profile = await ctx.db.get("profiles", args.profileId);
    if (!profile) return null;

    const snapshots = await ctx.db
      .query("snapshots")
      .withIndex("by_profile_id", (q) => q.eq("profileId", args.profileId))
      .collect();
    for (const snapshot of snapshots) {
      await ctx.db.delete("snapshots", snapshot._id);
    }
    // Group memberships point at this profile; drop them so groups never
    // hold orphaned rows.
    const memberships = await ctx.db
      .query("groupMemberships")
      .withIndex("by_profile_id", (q) => q.eq("profileId", args.profileId))
      .collect();
    for (const membership of memberships) {
      await ctx.db.delete("groupMemberships", membership._id);
    }
    await ctx.db.delete("profiles", args.profileId);
    // Saved daily rankings keep their own copies of each row; drop this
    // person from them too.
    await ctx.scheduler.runAfter(0, internal.boardRankings.scrubProfile, {
      profileId: args.profileId,
    });
    return null;
  },
});

const membershipStatusValidator = v.union(
  v.literal("pending"),
  v.literal("approved"),
  v.literal("rejected"),
);

export const getMyMembership = query({
  args: {},
  returns: v.union(
    v.object({
      profileId: v.id("profiles"),
      handle: v.string(),
      displayName: v.string(),
      status: membershipStatusValidator,
      active: v.boolean(),
    }),
    v.null(),
  ),
  handler: async (ctx) => {
    const viewer = await getXViewer(ctx);
    if (!viewer) return null;

    const profile = await ctx.db
      .query("profiles")
      .withIndex("by_x_user_id", (q) => q.eq("xUserId", viewer.xUserId))
      .unique();
    if (!profile) return null;

    return {
      profileId: profile._id,
      handle: profile.handle,
      displayName: profile.displayName,
      status:
        profile.membershipStatus ??
        (profile.active ? ("approved" as const) : ("rejected" as const)),
      active: profile.active,
    };
  },
});

export const requestToJoin = mutation({
  args: {},
  returns: v.object({
    profileId: v.id("profiles"),
    status: membershipStatusValidator,
  }),
  handler: async (ctx): Promise<{
    profileId: Id<"profiles">;
    status: "pending" | "approved" | "rejected";
  }> => {
    const viewer = await getXViewer(ctx);
    if (!viewer || !viewer.xUsername) {
      throw new Error("Sign in with X before requesting to join.");
    }

    const normalizedHandle = normalizeHandle(viewer.xUsername);
    const byXUserId = await ctx.db
      .query("profiles")
      .withIndex("by_x_user_id", (q) => q.eq("xUserId", viewer.xUserId))
      .unique();
    const existing =
      byXUserId ??
      (await ctx.db
        .query("profiles")
        .withIndex("by_normalized_handle", (q) =>
          q.eq("normalizedHandle", normalizedHandle),
        )
        .unique());
    const now = Date.now();

    if (existing) {
      const status =
        existing.membershipStatus ??
        (existing.active ? ("approved" as const) : ("pending" as const));
      if (status === "approved") {
        return { profileId: existing._id, status };
      }
      await ctx.db.patch("profiles", existing._id, {
        handle: viewer.xUsername,
        normalizedHandle,
        displayName: viewer.name,
        profileImageUrl: viewer.image,
        xUserId: viewer.xUserId,
        authUserId: viewer.userId,
        membershipStatus: "pending",
        source: "self-join",
        requestedAt: now,
        active: false,
        updatedAt: now,
      });
      return { profileId: existing._id, status: "pending" };
    }

    const profileId = await ctx.db.insert("profiles", {
      handle: viewer.xUsername,
      normalizedHandle,
      displayName: viewer.name,
      bio: null,
      profileImageUrl: viewer.image,
      xUserId: viewer.xUserId,
      active: false,
      syncStatus: "pending",
      syncError: null,
      currentImpressions: 0,
      currentPosts: 0,
      currentEngagements: 0,
      currentFollowers: 0,
      lastSyncedAt: null,
      addedAt: now,
      updatedAt: now,
      membershipStatus: "pending",
      source: "self-join",
      authUserId: viewer.userId,
      requestedAt: now,
    });
    return { profileId, status: "pending" };
  },
});

export const reviewMembership = mutation({
  args: {
    profileId: v.id("profiles"),
    decision: v.union(v.literal("approved"), v.literal("rejected")),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    await ctx.db.patch("profiles", args.profileId, {
      membershipStatus: args.decision,
      active: args.decision === "approved",
      reviewedAt: Date.now(),
      updatedAt: Date.now(),
    });
    // One profile sync, so an approved friend shows real numbers right away
    // instead of waiting for the next scheduled refresh.
    if (args.decision === "approved") {
      await ctx.scheduler.runAfter(0, internal.xSync.refreshOneInternal, {
        profileId: args.profileId,
      });
    }
    return null;
  },
});

export const findExistingForImport = internalQuery({
  args: {
    people: v.array(
      v.object({
        handle: v.string(),
        xUserId: v.string(),
      }),
    ),
  },
  returns: v.array(v.string()),
  handler: async (ctx, args) => {
    const existing = new Set<string>();
    for (const person of args.people.slice(0, 100)) {
      const byId = await ctx.db
        .query("profiles")
        .withIndex("by_x_user_id", (q) => q.eq("xUserId", person.xUserId))
        .unique();
      const byHandle = byId
        ? null
        : await ctx.db
            .query("profiles")
            .withIndex("by_normalized_handle", (q) =>
              q.eq("normalizedHandle", person.handle.toLowerCase()),
            )
            .unique();
      if (byId || byHandle) existing.add(person.xUserId);
    }
    return [...existing];
  },
});

// Fields needed to upsert one imported person from an X API lookup.
export type PreparedImportPerson = {
  handle: string;
  xUserId: string;
  displayName: string;
  bio: string | null;
  profileImageUrl: string | null;
  followerCount: number;
};

// Upserts one imported profile as approved and active. Shared by the bulk
// import commit and group list imports so both write profiles the same way.
export async function upsertImportedProfile(
  ctx: MutationCtx,
  person: PreparedImportPerson,
  source: "bulk" | "x-list" | "mention-queue",
): Promise<{ profileId: Id<"profiles">; created: boolean }> {
  const normalizedHandle = normalizeHandle(person.handle);
  const byId = await ctx.db
    .query("profiles")
    .withIndex("by_x_user_id", (q) => q.eq("xUserId", person.xUserId))
    .unique();
  const existing =
    byId ??
    (await ctx.db
      .query("profiles")
      .withIndex("by_normalized_handle", (q) =>
        q.eq("normalizedHandle", normalizedHandle),
      )
      .unique());
  const now = Date.now();

  if (existing) {
    await ctx.db.patch("profiles", existing._id, {
      handle: person.handle,
      normalizedHandle,
      displayName: person.displayName,
      bio: person.bio,
      profileImageUrl: person.profileImageUrl,
      xUserId: person.xUserId,
      currentFollowers: person.followerCount,
      membershipStatus: "approved",
      source,
      active: true,
      reviewedAt: now,
      updatedAt: now,
    });
    return { profileId: existing._id, created: false };
  }

  const profileId = await ctx.db.insert("profiles", {
    handle: person.handle,
    normalizedHandle,
    displayName: person.displayName,
    bio: person.bio,
    profileImageUrl: person.profileImageUrl,
    xUserId: person.xUserId,
    active: true,
    syncStatus: "pending",
    syncError: null,
    currentImpressions: 0,
    currentPosts: 0,
    currentEngagements: 0,
    currentFollowers: person.followerCount,
    lastSyncedAt: null,
    addedAt: now,
    updatedAt: now,
    membershipStatus: "approved",
    source,
    reviewedAt: now,
  });
  return { profileId, created: true };
}

export const importPrepared = internalMutation({
  args: {
    entries: v.array(importEntryValidator),
    source: v.union(v.literal("bulk"), v.literal("x-list")),
  },
  returns: v.object({
    created: v.number(),
    updated: v.number(),
    skipped: v.number(),
  }),
  handler: async (ctx, args) => {
    let created = 0;
    let updated = 0;
    let skipped = 0;

    for (const entry of args.entries.slice(0, 100)) {
      if (entry.status !== "valid" || !entry.xUserId) {
        skipped += 1;
        continue;
      }
      const result = await upsertImportedProfile(
        ctx,
        { ...entry, xUserId: entry.xUserId },
        args.source,
      );
      if (result.created) {
        created += 1;
      } else {
        updated += 1;
      }
    }
    return { created, updated, skipped };
  },
});

export const getForSync = internalQuery({
  args: { profileId: v.id("profiles") },
  returns: v.union(syncTargetValidator, v.null()),
  handler: async (ctx, args) => {
    const profile = await ctx.db.get("profiles", args.profileId);
    if (!profile || !profile.active) return null;
    return { profileId: profile._id, handle: profile.handle, xUserId: profile.xUserId };
  },
});

// Sync targets are paged in join order (addedAt), never score order. The old
// version read the impressions index ascending with a 100 row cap, so a board
// past 100 people silently skipped its highest-impression profiles every run.
export const listForSync = internalQuery({
  args: {
    cursor: v.union(v.string(), v.null()),
    numItems: v.number(),
  },
  returns: v.object({
    targets: v.array(syncTargetValidator),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const numItems = Math.min(Math.max(Math.floor(args.numItems), 1), 200);
    const page = await ctx.db
      .query("profiles")
      .withIndex("by_active_and_added_at", (q) => q.eq("active", true))
      .paginate({ cursor: args.cursor, numItems });
    return {
      targets: page.page.map((profile) => ({
        profileId: profile._id,
        handle: profile.handle,
        xUserId: profile.xUserId,
      })),
      continueCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});

export const recordSyncFailure = internalMutation({
  args: {
    profileId: v.id("profiles"),
    status: syncStatusValidator,
    message: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.patch("profiles", args.profileId, {
      syncStatus: args.status,
      syncError: args.message.slice(0, 280),
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const recordSyncSuccess = internalMutation({
  args: {
    profileId: v.id("profiles"),
    handle: v.string(),
    displayName: v.string(),
    bio: v.union(v.string(), v.null()),
    profileImageUrl: v.union(v.string(), v.null()),
    xUserId: v.string(),
    impressions: v.number(),
    postCount: v.number(),
    engagementCount: v.number(),
    followerCount: v.number(),
    windowStart: v.number(),
    windowEnd: v.number(),
    convexPostCount: v.number(),
    convexImpressions: v.number(),
    convexEngagements: v.number(),
    convexPosts: v.array(convexPostValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const capturedAt = Date.now();
    await ctx.db.patch("profiles", args.profileId, {
      handle: args.handle,
      normalizedHandle: args.handle.toLowerCase(),
      displayName: args.displayName,
      bio: args.bio,
      profileImageUrl: args.profileImageUrl,
      xUserId: args.xUserId,
      syncStatus: "synced",
      syncError: null,
      currentImpressions: args.impressions,
      currentPosts: args.postCount,
      currentEngagements: args.engagementCount,
      currentFollowers: args.followerCount,
      currentConvexPosts: args.convexPostCount,
      currentConvexImpressions: args.convexImpressions,
      currentConvexEngagements: args.convexEngagements,
      convexScannedAt: capturedAt,
      lastSyncedAt: capturedAt,
      updatedAt: capturedAt,
    });

    const existingSnapshot = await ctx.db
      .query("snapshots")
      .withIndex("by_profile_id_and_window_end", (q) =>
        q.eq("profileId", args.profileId).eq("windowEnd", args.windowEnd),
      )
      .unique();

    const snapshot = {
      profileId: args.profileId,
      windowStart: args.windowStart,
      windowEnd: args.windowEnd,
      capturedAt,
      impressions: args.impressions,
      postCount: args.postCount,
      engagementCount: args.engagementCount,
      followerCount: args.followerCount,
      convexPostCount: args.convexPostCount,
      convexImpressions: args.convexImpressions,
      convexEngagements: args.convexEngagements,
      convexPosts: args.convexPosts,
    };

    if (existingSnapshot) {
      await ctx.db.patch("snapshots", existingSnapshot._id, snapshot);
    } else {
      await ctx.db.insert("snapshots", snapshot);
    }

    // Store the trend now so the Convex board reads it from the profile.
    const trend = computeConvexTrend(
      await loadSnapshotHistory(ctx, args.profileId),
    );
    await ctx.db.patch("profiles", args.profileId, {
      convexWeeklyChange: trend.convexWeeklyChange,
      convexStreak: trend.convexStreak,
      convexPostsStored: trend.convexPostsStored,
    });
    return null;
  },
});
