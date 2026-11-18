import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = import.meta.glob([
  "../convex/**/*.{ts,js}",
  "!../convex/**/*.d.ts",
]);

const previousToken = process.env.X_BEARER_TOKEN;

beforeEach(() => {
  process.env.X_BEARER_TOKEN = "test-token";
});

afterEach(() => {
  if (previousToken === undefined) delete process.env.X_BEARER_TOKEN;
  else process.env.X_BEARER_TOKEN = previousToken;
  vi.unstubAllGlobals();
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function xUser(username: string) {
  return { id: `id-${username}`, name: username, username, public_metrics: {} };
}

// X answers batched user lookups (by id and by username) and an empty
// 7 day post page.
function stubXOk() {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === "/2/users/by") {
      const usernames = (url.searchParams.get("usernames") ?? "").split(",");
      return jsonResponse(200, { data: usernames.map(xUser) });
    }
    if (url.pathname === "/2/users") {
      const ids = (url.searchParams.get("ids") ?? "").split(",");
      return jsonResponse(200, { data: ids.map((id) => xUser(id.replace(/^id-/, ""))) });
    }
    return jsonResponse(200, { data: [], meta: {} });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function stubXRateLimited() {
  const fetchMock = vi.fn(async () =>
    jsonResponse(429, { title: "Too Many Requests", detail: "Too Many Requests" }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function requestedPaths(fetchMock: ReturnType<typeof vi.fn>): Array<string> {
  return fetchMock.mock.calls.map(([input]) => {
    const value = input as string | URL | Request;
    return new URL(value instanceof Request ? value.url : value.toString()).pathname;
  });
}

function stubXSpendCap() {
  const fetchMock = vi.fn(async () =>
    jsonResponse(429, { title: "UsageCapExceeded", detail: "Your monthly spend cap has been reached." }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function seedProfiles(t: TestConvex<typeof schema>, count: number) {
  await t.run(async (ctx) => {
    for (let index = 0; index < count; index += 1) {
      await ctx.db.insert("profiles", {
        handle: `yapper${index}`,
        normalizedHandle: `yapper${index}`,
        displayName: `Yapper ${index}`,
        bio: null,
        profileImageUrl: null,
        xUserId: null,
        active: true,
        syncStatus: "synced",
        syncError: null,
        currentImpressions: 100,
        currentPosts: 1,
        currentEngagements: 1,
        currentFollowers: 1,
        lastSyncedAt: 1_000_000,
        addedAt: 1_000_000 + index,
        updatedAt: 1_000_000 + index,
      });
    }
  });
}

test("a spend cap halt shows on the board and schedules a retry", async () => {
  const t = convexTest(schema, modules);
  await seedProfiles(t, 3);
  const fetchMock = stubXSpendCap();

  const result = await t.action(internal.xSync.refreshAllScheduled, {});
  expect(result.haltedReason).toMatch(/spend cap/);
  expect(result.retryScheduled).toBe(true);
  // Halts on the first profile, so X is called once, not once per person.
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const health = await t.query(api.profiles.getSyncHealth, {});
  expect(health.haltedAt).not.toBeNull();
  expect(health.haltedReason).toMatch(/spend cap/);
  expect(health.boardSyncedAt).toBeNull();

  const scheduled = await t.run(
    async (ctx) => await ctx.db.system.query("_scheduled_functions").collect(),
  );
  expect(scheduled.some((job) => job.name.includes("refreshAllContinuation"))).toBe(true);
});

test("a finished pass sets the board time and clears the halt", async () => {
  const t = convexTest(schema, modules);
  await seedProfiles(t, 3);
  stubXSpendCap();
  await t.action(internal.xSync.refreshAllScheduled, {});

  stubXOk();
  const result = await t.action(internal.xSync.refreshAllScheduled, {});
  expect(result.synced).toBe(3);

  const health = await t.query(api.profiles.getSyncHealth, {});
  expect(health.haltedAt).toBeNull();
  expect(health.boardSyncedAt).not.toBeNull();
});

test("one batched lookup resolves a whole batch, by id once a profile synced", async () => {
  const t = convexTest(schema, modules);
  await seedProfiles(t, 3);
  const firstMock = stubXOk();
  await t.action(internal.xSync.refreshAllScheduled, {});
  const firstPaths = requestedPaths(firstMock);
  expect(firstPaths.filter((path) => path === "/2/users/by")).toHaveLength(1);
  expect(firstPaths.filter((path) => path.startsWith("/2/users/by/username"))).toHaveLength(0);

  // The first pass stored each xUserId, so the next pass looks up by id only.
  const secondMock = stubXOk();
  const result = await t.action(internal.xSync.refreshAllScheduled, {});
  expect(result.synced).toBe(3);
  const secondPaths = requestedPaths(secondMock);
  expect(secondPaths.filter((path) => path === "/2/users")).toHaveLength(1);
  expect(secondPaths.filter((path) => path === "/2/users/by")).toHaveLength(0);
});

test("a rate limit halts the pass and retries after one X window", async () => {
  const t = convexTest(schema, modules);
  await seedProfiles(t, 3);
  const fetchMock = stubXRateLimited();

  const result = await t.action(internal.xSync.refreshAllScheduled, {});
  expect(result.haltedReason).toMatch(/rate limit/i);
  expect(result.retryScheduled).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const scheduled = await t.run(
    async (ctx) => await ctx.db.system.query("_scheduled_functions").collect(),
  );
  const retry = scheduled.find((job) => job.name.includes("refreshAllContinuation"));
  expect(retry).toBeDefined();
  // 16 minutes, not the 2 hour spend cap wait.
  const delay = (retry?.scheduledTime ?? 0) - Date.now();
  expect(delay).toBeGreaterThan(10 * 60 * 1000);
  expect(delay).toBeLessThan(20 * 60 * 1000);
});

test("the hourly tick starts a pass only when the schedule is due", async () => {
  const t = convexTest(schema, modules);
  vi.useFakeTimers();
  try {
    // Thu 2:00 PM PST: weekly is not due.
    vi.setSystemTime(new Date("2026-11-19T22:00:00Z"));
    expect(await t.mutation(internal.xAutomation.boardSyncTick, {})).toBe(false);
    // Fri 1:00 PM PST: still before the slot.
    vi.setSystemTime(new Date("2026-11-20T21:00:00Z"));
    expect(await t.mutation(internal.xAutomation.boardSyncTick, {})).toBe(false);
    // Fri 2:00 PM PST: due.
    vi.setSystemTime(new Date("2026-11-20T22:00:00Z"));
    expect(await t.mutation(internal.xAutomation.boardSyncTick, {})).toBe(true);
    // Paused: never due.
    await t.run(async (ctx) => {
      await ctx.db.insert("xAutomationSettings", {
        key: "x",
        boardSync: "off",
        mentionScan: false,
        updatedAt: Date.now(),
      });
    });
    expect(await t.mutation(internal.xAutomation.boardSyncTick, {})).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("an old retry chain stops once a newer pass started", async () => {
  const t = convexTest(schema, modules);
  await seedProfiles(t, 2);
  await t.mutation(internal.syncRuns.start, { runStartedAt: 1 });
  await t.mutation(internal.syncRuns.start, { runStartedAt: 2 });
  const fetchMock = stubXOk();

  await t.action(internal.xSync.refreshAllContinuation, {
    cursor: null,
    runStartedAt: 1,
    processed: 0,
    synced: 0,
    failed: 0,
  });
  expect(fetchMock).not.toHaveBeenCalled();
});
