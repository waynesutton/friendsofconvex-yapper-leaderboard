// Rough X API cost of one full board pass at X pay per use list prices:
// one post read per post in each person's 7 day window, plus one user read
// per person. X does not bill a resource twice in one UTC day, so a second
// pass on the same day costs less than this. Admin only, never public.

const POST_READ_USD = 0.005;
const USER_READ_USD = 0.01;
const PASSES_PER_30_DAYS = { weekly: 30 / 7, daily: 30, off: 0 } as const;

export function estimatePassCost(
  profiles: ReadonlyArray<{ active: boolean; currentPosts: number }>,
): number {
  let cost = 0;
  for (const profile of profiles) {
    if (!profile.active) continue;
    cost += profile.currentPosts * POST_READ_USD + USER_READ_USD;
  }
  return cost;
}

export function estimateMonthlyCost(
  passCost: number,
  mode: keyof typeof PASSES_PER_30_DAYS,
): number {
  return passCost * PASSES_PER_30_DAYS[mode];
}

export function formatUsd(amount: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: amount < 10 ? 2 : 0,
  }).format(amount);
}
