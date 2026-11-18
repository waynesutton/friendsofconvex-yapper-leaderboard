import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  action,
  type ActionCtx,
  internalAction,
} from "./_generated/server";
import { HALT_RETRY_DELAY_MS, MAX_HALT_RETRIES, RATE_LIMIT_RETRY_DELAY_MS } from "./syncRuns";
import { syncResultValidator } from "./validators";
import { lookupUsers, requestX, X_API_ORIGIN, type XUser } from "./xApi";
import {
  isHaltError,
  isRateLimitError,
  parsePostPage,
  truncateText,
} from "./xSyncParsing";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const PROFILE_USER_FIELDS = "description,profile_image_url,public_metrics,protected";

// Cap stored Convex posts at the sync per page fetch limit.
const CONVEX_POST_STORE_LIMIT = 100;
const CONVEX_POST_TEXT_LIMIT = 200;

// How many profiles one listForSync page returns. Small enough that a batch
// plus its X API calls always fits the action deadline below.
const SYNC_BATCH_SIZE = 25;
// Leave headroom inside Convex's 10 minute action limit. When the deadline
// passes with pages remaining, the run continues in a scheduled action.
const SYNC_DEADLINE_MS = 8 * 60 * 1000;

type SyncTarget = {
  profileId: Id<"profiles">;
  handle: string;
  xUserId: string | null;
};

type ResolvedUser = { user: XUser } | { error: string };

type SyncResult = {
  status: "synced" | "missing_key" | "error";
  handle: string;
  impressions: number;
  postCount: number;
  message: string | null;
};

type StoredConvexPost = {
  postId: string;
  url: string;
  text: string;
  postedAt: number;
  impressions: number;
  engagements: number;
};

async function requireAdminAction(ctx: ActionCtx): Promise<void> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Sign in with X to continue.");
  const isAdmin: boolean = await ctx.runQuery(internal.authz.isAdminUser, {
    userId,
  });
  if (!isAdmin) throw new Error("This X account is not on the admin allowlist.");
}

// Resolves up to 25 profiles with at most two X calls: by id for profiles
// that synced before (this also follows renamed handles), then by username
// for the rest and for any id X did not return. Throws on request level
// errors such as a spend cap or rate limit, which halt the whole pass.
async function resolveUsers(
  token: string,
  targets: Array<SyncTarget>,
): Promise<Map<Id<"profiles">, ResolvedUser>> {
  const resolved = new Map<Id<"profiles">, ResolvedUser>();
  const ids = targets.flatMap((target) => (target.xUserId ? [target.xUserId] : []));
  const byId = await lookupUsers(token, "ids", ids, PROFILE_USER_FIELDS);
  const usersById = new Map(byId.users.map((user) => [user.id, user]));

  const needName: Array<SyncTarget> = [];
  for (const target of targets) {
    const user = target.xUserId ? usersById.get(target.xUserId) : undefined;
    if (user) resolved.set(target.profileId, { user });
    else needName.push(target);
  }

  const byName = await lookupUsers(
    token,
    "usernames",
    needName.map((target) => target.handle),
    PROFILE_USER_FIELDS,
  );
  const usersByName = new Map(byName.users.map((user) => [user.username.toLowerCase(), user]));
  for (const target of needName) {
    const key = target.handle.toLowerCase();
    const user = usersByName.get(key);
    const error =
      byName.errors.get(key) ??
      (target.xUserId ? byId.errors.get(target.xUserId) : undefined) ??
      "X account not found.";
    resolved.set(target.profileId, user ? { user } : { error });
  }
  return resolved;
}

function startOfUtcDay(timestamp: number): number {
  const date = new Date(timestamp);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

// `preset` is the user from a batch lookup. Without it (single refresh, or a
// batch lookup that failed for a non halting reason) the profile looks
// itself up.
async function syncProfile(
  ctx: ActionCtx,
  target: SyncTarget,
  preset?: ResolvedUser,
): Promise<SyncResult> {
  const token = process.env.X_BEARER_TOKEN;
  if (!token) {
    const message = "Add X_BEARER_TOKEN to this Convex deployment to sync metrics.";
    await ctx.runMutation(internal.profiles.recordSyncFailure, {
      profileId: target.profileId,
      status: "pending",
      message,
    });
    return {
      status: "missing_key",
      handle: target.handle,
      impressions: 0,
      postCount: 0,
      message,
    };
  }

  try {
    const resolved = preset ?? (await resolveUsers(token, [target])).get(target.profileId);
    if (!resolved || "error" in resolved) {
      throw new Error(resolved?.error ?? "X account not found.");
    }
    const user = resolved.user;

    const windowEnd = Date.now();
    const windowStart = windowEnd - SEVEN_DAYS_MS;
    let nextToken: string | null = null;
    let impressions = 0;
    let postCount = 0;
    let engagementCount = 0;
    let convexPostCount = 0;
    let convexImpressions = 0;
    let convexEngagements = 0;
    const convexPosts: Array<StoredConvexPost> = [];

    for (let page = 0; page < 10; page += 1) {
      const postsUrl = new URL(`/2/users/${user.id}/tweets`, X_API_ORIGIN);
      postsUrl.searchParams.set("start_time", new Date(windowStart).toISOString());
      postsUrl.searchParams.set("max_results", "100");
      // Replies count as posts, matching the posts number in X analytics.
      // Only reposts are excluded, and parsePostPage double checks that with
      // referenced_tweets because X's exclude filter has leaked before.
      postsUrl.searchParams.set("exclude", "retweets");
      postsUrl.searchParams.set(
        "tweet.fields",
        "created_at,public_metrics,text,referenced_tweets,note_tweet,entities",
      );
      if (nextToken) postsUrl.searchParams.set("pagination_token", nextToken);

      const pageResult = parsePostPage(await requestX(postsUrl, token));
      // Every metric below counts the same filtered set, so Posts,
      // Engagements, Impressions, and the Convex mention totals always
      // describe one consistent group of posts.
      const countedPosts = pageResult.posts.filter((post) => !post.isRepost);
      for (const post of countedPosts) {
        impressions += post.impressionCount;
        engagementCount += post.engagementCount;

        // The mention scan reuses this same fetch, so it costs zero extra
        // X API calls. mentionsConvex covers the post text, long form note
        // text, and expanded convex.dev links.
        if (post.mentionsConvex) {
          convexPostCount += 1;
          convexImpressions += post.impressionCount;
          convexEngagements += post.engagementCount;
          if (convexPosts.length < CONVEX_POST_STORE_LIMIT && post.id) {
            convexPosts.push({
              postId: post.id,
              url: `https://x.com/${user.username}/status/${post.id}`,
              text: truncateText(post.text, CONVEX_POST_TEXT_LIMIT),
              postedAt: post.createdAt,
              impressions: post.impressionCount,
              engagements: post.engagementCount,
            });
          }
        }
      }
      postCount += countedPosts.length;
      nextToken = pageResult.nextToken;
      if (!nextToken) break;
    }

    await ctx.runMutation(internal.profiles.recordSyncSuccess, {
      profileId: target.profileId,
      handle: user.username,
      displayName: user.name,
      bio: user.description,
      profileImageUrl: user.profileImageUrl,
      xUserId: user.id,
      impressions,
      postCount,
      engagementCount,
      followerCount: user.followerCount,
      windowStart,
      windowEnd: startOfUtcDay(windowEnd),
      convexPostCount,
      convexImpressions,
      convexEngagements,
      convexPosts,
    });

    return {
      status: "synced",
      handle: user.username,
      impressions,
      postCount,
      message: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "X sync failed.";
    await ctx.runMutation(internal.profiles.recordSyncFailure, {
      profileId: target.profileId,
      status: "error",
      message,
    });
    return {
      status: "error",
      handle: target.handle,
      impressions: 0,
      postCount: 0,
      message,
    };
  }
}

type RefreshTotals = {
  processed: number;
  synced: number;
  failed: number;
};

type SyncPage = {
  targets: Array<SyncTarget>;
  continueCursor: string;
  isDone: boolean;
};

type SyncBatchOutcome = {
  nextCursor: string | null;
  // Set when the run stopped early because X is refusing every request
  // (billing cycle spend cap). Profiles not yet reached keep their previous
  // status and metrics, so the board shows the last good numbers.
  haltedReason: string | null;
  // Cursor of the page that halted, so a retry resumes there.
  haltCursor: string | null;
};

// Syncs one batch: a single user lookup for the whole batch, then each
// profile's posts in turn. Returns the halt reason when X refuses for the
// whole app (spend cap or rate limit), since every later call would fail the
// same way and each one still costs a request.
async function syncChunk(
  ctx: ActionCtx,
  chunk: Array<SyncTarget>,
  totals: RefreshTotals,
): Promise<string | null> {
  const token = process.env.X_BEARER_TOKEN;
  let resolved: Map<Id<"profiles">, ResolvedUser> | null = null;
  if (token && chunk.length > 0) {
    try {
      resolved = await resolveUsers(token, chunk);
    } catch (error) {
      const message = error instanceof Error ? error.message : "X user lookup failed.";
      if (isHaltError(message)) {
        console.warn(`X sync halted at @${chunk[0].handle}: ${message}`);
        return message;
      }
      // Anything else (a bad handle in the batch, a network blip): each
      // profile looks itself up instead.
    }
  }
  for (const target of chunk) {
    const result = await syncProfile(ctx, target, resolved?.get(target.profileId));
    totals.processed += 1;
    if (result.status === "synced") totals.synced += 1;
    else totals.failed += 1;
    if (result.status === "error" && isHaltError(result.message)) {
      console.warn(
        `X sync halted at @${target.handle}: ${result.message} Remaining profiles keep their last synced metrics.`,
      );
      return result.message;
    }
  }
  return null;
}

// Drains listForSync pages from the given cursor. Sequential requests keep
// the integration comfortably below X rate limits. Stops early when the
// action deadline nears so the caller can schedule a continuation instead of
// timing out; every active profile still gets exactly one attempt per run.
async function syncBatchesFrom(
  ctx: ActionCtx,
  startCursor: string | null,
  totals: RefreshTotals,
): Promise<SyncBatchOutcome> {
  const startedAt = Date.now();
  let cursor: string | null = startCursor;
  for (;;) {
    const page: SyncPage = await ctx.runQuery(internal.profiles.listForSync, {
      cursor,
      numItems: SYNC_BATCH_SIZE,
    });
    const haltedReason = await syncChunk(ctx, page.targets, totals);
    if (haltedReason !== null) {
      return { nextCursor: null, haltedReason, haltCursor: cursor };
    }
    if (page.isDone) return { nextCursor: null, haltedReason: null, haltCursor: null };
    cursor = page.continueCursor;
    if (Date.now() - startedAt > SYNC_DEADLINE_MS) {
      return { nextCursor: cursor, haltedReason: null, haltCursor: null };
    }
  }
}

// Records how a full pass segment ended: schedules the next segment, a halt
// retry, or marks the pass finished. Returns whether a retry was scheduled.
async function settleFullPass(
  ctx: ActionCtx,
  runStartedAt: number,
  outcome: SyncBatchOutcome,
  totals: RefreshTotals,
): Promise<boolean> {
  if (outcome.haltedReason !== null) {
    const { retry, retryCount } = await ctx.runMutation(internal.syncRuns.halt, {
      runStartedAt,
      reason: outcome.haltedReason,
    });
    if (retry) {
      const rateLimited = isRateLimitError(outcome.haltedReason);
      await ctx.scheduler.runAfter(
        rateLimited ? RATE_LIMIT_RETRY_DELAY_MS : HALT_RETRY_DELAY_MS,
        internal.xSync.refreshAllContinuation,
        { cursor: outcome.haltCursor, runStartedAt, ...totals },
      );
      console.warn(
        `refreshAll halt retry ${retryCount} of ${MAX_HALT_RETRIES} scheduled in ${rateLimited ? "16 minutes" : "2 hours"}.`,
      );
    }
    return retry;
  }
  if (outcome.nextCursor !== null) {
    await ctx.scheduler.runAfter(0, internal.xSync.refreshAllContinuation, {
      cursor: outcome.nextCursor,
      runStartedAt,
      ...totals,
    });
    return false;
  }
  await ctx.runMutation(internal.syncRuns.finish, { runStartedAt });
  return false;
}

async function syncAllProfiles(ctx: ActionCtx): Promise<{
  processed: number;
  synced: number;
  failed: number;
  missingKey: boolean;
  remainderScheduled: boolean;
  haltedReason: string | null;
  retryScheduled: boolean;
}> {
  if (!process.env.X_BEARER_TOKEN) {
    return {
      processed: 0,
      synced: 0,
      failed: 0,
      missingKey: true,
      remainderScheduled: false,
      haltedReason: null,
      retryScheduled: false,
    };
  }

  const runStartedAt = Date.now();
  await ctx.runMutation(internal.syncRuns.start, { runStartedAt });
  const totals: RefreshTotals = { processed: 0, synced: 0, failed: 0 };
  const outcome = await syncBatchesFrom(ctx, null, totals);
  const retryScheduled = await settleFullPass(ctx, runStartedAt, outcome, totals);

  return {
    ...totals,
    missingKey: false,
    remainderScheduled: outcome.nextCursor !== null,
    haltedReason: outcome.haltedReason,
    retryScheduled,
  };
}

// Syncs an explicit list of profiles, used by group rescans. Same deadline
// and spend cap rules as the full pass; leftovers continue in the background.
async function syncTargetList(
  ctx: ActionCtx,
  targets: Array<SyncTarget>,
  totals: RefreshTotals,
): Promise<{ remaining: Array<SyncTarget>; haltedReason: string | null }> {
  const startedAt = Date.now();
  for (let index = 0; index < targets.length; index += SYNC_BATCH_SIZE) {
    if (Date.now() - startedAt > SYNC_DEADLINE_MS) {
      return { remaining: targets.slice(index), haltedReason: null };
    }
    const haltedReason = await syncChunk(
      ctx,
      targets.slice(index, index + SYNC_BATCH_SIZE),
      totals,
    );
    if (haltedReason !== null) return { remaining: [], haltedReason };
  }
  return { remaining: [], haltedReason: null };
}

export const refreshOne = action({
  args: { profileId: v.id("profiles") },
  returns: syncResultValidator,
  handler: async (ctx, args): Promise<SyncResult> => {
    await requireAdminAction(ctx);
    const target: SyncTarget | null = await ctx.runQuery(
      internal.profiles.getForSync,
      { profileId: args.profileId },
    );
    if (!target) {
      return {
        status: "error" as const,
        handle: "unknown",
        impressions: 0,
        postCount: 0,
        message: "This profile is inactive or no longer exists.",
      };
    }
    return await syncProfile(ctx, target);
  },
});

// Backend-only single profile sync, scheduled after the mention queue adds
// someone or a join request is approved, so their metrics fill in without
// waiting for the next scheduled refresh.
export const refreshOneInternal = internalAction({
  args: { profileId: v.id("profiles") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const target: SyncTarget | null = await ctx.runQuery(
      internal.profiles.getForSync,
      { profileId: args.profileId },
    );
    if (target) await syncProfile(ctx, target);
    return null;
  },
});

const refreshAllResultValidator = v.object({
  processed: v.number(),
  synced: v.number(),
  failed: v.number(),
  missingKey: v.boolean(),
  remainderScheduled: v.boolean(),
  haltedReason: v.union(v.string(), v.null()),
  retryScheduled: v.boolean(),
});

export const refreshAll = action({
  args: {},
  returns: refreshAllResultValidator,
  handler: async (ctx) => {
    await requireAdminAction(ctx);
    return await syncAllProfiles(ctx);
  },
});

export const refreshAllScheduled = internalAction({
  args: {},
  returns: refreshAllResultValidator,
  handler: async (ctx) => await syncAllProfiles(ctx),
});

// Picks up a full pass that ran out of action time or halted on a spend cap,
// resuming from the stored cursor with the running totals. Reschedules itself
// until every active profile has been attempted once. A chain whose pass was
// replaced by a newer one (next cron or Sync everyone) stops right away.
export const refreshAllContinuation = internalAction({
  args: {
    cursor: v.union(v.string(), v.null()),
    // Optional so continuations scheduled before run tracking still finish.
    runStartedAt: v.optional(v.number()),
    processed: v.number(),
    synced: v.number(),
    failed: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.runStartedAt !== undefined) {
      const current: boolean = await ctx.runQuery(internal.syncRuns.isCurrent, {
        runStartedAt: args.runStartedAt,
      });
      if (!current) return null;
    }
    const totals: RefreshTotals = {
      processed: args.processed,
      synced: args.synced,
      failed: args.failed,
    };
    const outcome = await syncBatchesFrom(ctx, args.cursor, totals);
    if (args.runStartedAt !== undefined) {
      await settleFullPass(ctx, args.runStartedAt, outcome, totals);
    } else if (outcome.nextCursor !== null) {
      await ctx.scheduler.runAfter(0, internal.xSync.refreshAllContinuation, {
        cursor: outcome.nextCursor,
        ...totals,
      });
    }
    console.log(
      `refreshAll ${outcome.haltedReason ? `halted: ${outcome.haltedReason}` : outcome.nextCursor ? "continuing" : "complete"}: ${totals.synced} synced, ${totals.failed} failed, ${totals.processed} processed.`,
    );
    return null;
  },
});

type GroupRescanResult = {
  groupName: string;
  processed: number;
  synced: number;
  failed: number;
  missingKey: boolean;
  remainingScheduled: number;
  haltedReason: string | null;
};

const refreshGroupResultValidator = v.object({
  groupName: v.string(),
  processed: v.number(),
  synced: v.number(),
  failed: v.number(),
  missingKey: v.boolean(),
  remainingScheduled: v.number(),
  haltedReason: v.union(v.string(), v.null()),
});

// Rescans one group's members (active, not legends) without touching the
// rest of the board or the board freshness label.
export const refreshGroup = action({
  args: { groupId: v.id("groups") },
  returns: refreshGroupResultValidator,
  handler: async (ctx, args): Promise<GroupRescanResult> => {
    await requireAdminAction(ctx);
    const group: { name: string; targets: Array<SyncTarget> } | null =
      await ctx.runQuery(internal.groups.listSyncTargets, { groupId: args.groupId });
    if (!group) throw new Error("This group no longer exists.");
    const empty: Omit<GroupRescanResult, "missingKey"> = {
      groupName: group.name,
      processed: 0,
      synced: 0,
      failed: 0,
      remainingScheduled: 0,
      haltedReason: null,
    };
    if (!process.env.X_BEARER_TOKEN) return { ...empty, missingKey: true };
    const totals: RefreshTotals = { processed: 0, synced: 0, failed: 0 };
    const { remaining, haltedReason } = await syncTargetList(ctx, group.targets, totals);
    if (remaining.length > 0) {
      await ctx.scheduler.runAfter(0, internal.xSync.refreshTargetsContinuation, {
        profileIds: remaining.map((target) => target.profileId),
      });
    }
    return {
      ...empty,
      ...totals,
      missingKey: false,
      remainingScheduled: remaining.length,
      haltedReason,
    };
  },
});

// Background leftovers of a group rescan that ran past the action deadline.
export const refreshTargetsContinuation = internalAction({
  args: { profileIds: v.array(v.id("profiles")) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const targets: Array<SyncTarget> = [];
    for (const profileId of args.profileIds) {
      const target: SyncTarget | null = await ctx.runQuery(internal.profiles.getForSync, {
        profileId,
      });
      if (target) targets.push(target);
    }
    const totals: RefreshTotals = { processed: 0, synced: 0, failed: 0 };
    const { remaining } = await syncTargetList(ctx, targets, totals);
    if (remaining.length > 0) {
      await ctx.scheduler.runAfter(0, internal.xSync.refreshTargetsContinuation, {
        profileIds: remaining.map((target) => target.profileId),
      });
    }
    return null;
  },
});
