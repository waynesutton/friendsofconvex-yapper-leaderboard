import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { authTables } from "@convex-dev/auth/server";
import { boardRankingRowValidator, boardShareRowValidator } from "./validators";

const syncStatus = v.union(
  v.literal("pending"),
  v.literal("synced"),
  v.literal("error"),
);

const giftCampaignStatus = v.union(
  v.literal("provisioning"),
  v.literal("active"),
  v.literal("closed"),
  v.literal("error"),
);

const giftRecipientStatus = v.union(
  v.literal("provisioning"),
  v.literal("ready"),
  v.literal("sent"),
  v.literal("opened"),
  v.literal("revealed"),
  v.literal("redeemed"),
  v.literal("cancelled"),
  v.literal("error"),
);

const fourthwallGiftStatus = v.union(
  v.literal("pending"),
  v.literal("available"),
  v.literal("redeemed"),
  v.literal("cancelled"),
  v.literal("error"),
);

const giftIntentCommand = v.union(
  v.literal("gift"),
  v.literal("stop"),
  v.literal("ignored"),
);

// A post that matched the Convex mention scan, stored on the snapshot so the
// board can reveal the actual posts without extra X API calls.
const convexPost = v.object({
  postId: v.string(),
  url: v.string(),
  text: v.string(),
  postedAt: v.number(),
  impressions: v.number(),
  engagements: v.number(),
});

export default defineSchema({
  ...authTables,

  users: defineTable({
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    email: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    phone: v.optional(v.string()),
    phoneVerificationTime: v.optional(v.number()),
    isAnonymous: v.optional(v.boolean()),
    xUserId: v.optional(v.string()),
    xUsername: v.optional(v.string()),
    xDescription: v.optional(v.string()),
  })
    .index("email", ["email"])
    .index("phone", ["phone"])
    .index("by_x_user_id", ["xUserId"]),

  profiles: defineTable({
    handle: v.string(),
    normalizedHandle: v.string(),
    displayName: v.string(),
    bio: v.union(v.string(), v.null()),
    profileImageUrl: v.union(v.string(), v.null()),
    xUserId: v.union(v.string(), v.null()),
    active: v.boolean(),
    syncStatus,
    syncError: v.union(v.string(), v.null()),
    currentImpressions: v.number(),
    currentPosts: v.number(),
    currentEngagements: v.number(),
    currentFollowers: v.number(),
    lastSyncedAt: v.union(v.number(), v.null()),
    // Convex mention scan mirrors of the latest snapshot. Optional so profiles
    // synced before the feature stay valid; missing convexScannedAt means
    // "not scanned yet".
    currentConvexPosts: v.optional(v.number()),
    currentConvexImpressions: v.optional(v.number()),
    currentConvexEngagements: v.optional(v.number()),
    convexScannedAt: v.optional(v.number()),
    // Trend from snapshot history, stored at sync so the Convex board never
    // reads history on page load. Missing means "not computed yet".
    convexWeeklyChange: v.optional(v.union(v.number(), v.null())),
    convexStreak: v.optional(v.number()),
    convexPostsStored: v.optional(v.number()),
    addedAt: v.number(),
    updatedAt: v.number(),
    membershipStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("approved"),
        v.literal("rejected"),
      ),
    ),
    source: v.optional(
      v.union(
        v.literal("manual"),
        v.literal("bulk"),
        v.literal("x-list"),
        v.literal("self-join"),
        v.literal("mention-queue"),
      ),
    ),
    authUserId: v.optional(v.id("users")),
    requestedAt: v.optional(v.number()),
    reviewedAt: v.optional(v.number()),
    // Legend status: an undefeated champion pulled out of every ranking and
    // given a public legend page. Separate from `active`, which hides someone
    // entirely. Missing means they are still competing. `retiredAt` and
    // `retiredNote` are the pre-rename names, kept readable only so the
    // backfill in migrations.ts can move them; nothing else reads them.
    legendAt: v.optional(v.number()),
    legendNote: v.optional(v.string()),
    retiredAt: v.optional(v.number()),
    retiredNote: v.optional(v.string()),
  })
    .index("by_normalized_handle", ["normalizedHandle"])
    .index("by_x_user_id", ["xUserId"])
    .index("by_active_and_current_impressions", [
      "active",
      "currentImpressions",
    ])
    // Score-blind sync order: the daily refresh pages this index so every
    // active profile gets one attempt per run, however large the board gets.
    .index("by_active_and_added_at", ["active", "addedAt"])
    .index("by_added_at", ["addedAt"])
    .index("by_membership_status_and_added_at", [
      "membershipStatus",
      "addedAt",
    ])
    .searchIndex("search_display_name", { searchField: "displayName" }),

  // Admins granted from /admin/team. The ADMIN_X_USER_IDS env list stays the
  // owner tier: always admin and never removable from the UI, so a bad grant
  // or removal can't lock everyone out.
  adminGrants: defineTable({
    xUserId: v.string(),
    handle: v.string(),
    displayName: v.string(),
    profileImageUrl: v.union(v.string(), v.null()),
    grantedByUserId: v.id("users"),
    grantedByHandle: v.union(v.string(), v.null()),
    grantedAt: v.number(),
  })
    .index("by_x_user_id", ["xUserId"])
    .index("by_granted_at", ["grantedAt"]),

  snapshots: defineTable({
    profileId: v.id("profiles"),
    windowStart: v.number(),
    windowEnd: v.number(),
    capturedAt: v.number(),
    impressions: v.number(),
    postCount: v.number(),
    engagementCount: v.number(),
    followerCount: v.number(),
    // Convex mention scan results. Optional so pre-feature snapshots load
    // without a migration.
    convexPostCount: v.optional(v.number()),
    convexImpressions: v.optional(v.number()),
    convexEngagements: v.optional(v.number()),
    convexPosts: v.optional(v.array(convexPost)),
  })
    .index("by_profile_id", ["profileId"])
    .index("by_profile_id_and_window_end", ["profileId", "windowEnd"]),

  // Posts that mention the @convex X account, read from the X mentions
  // timeline. Feeds the admin mention queue; pruned after 35 days.
  mentionPosts: defineTable({
    postId: v.string(),
    authorXUserId: v.string(),
    text: v.string(),
    url: v.string(),
    postedAt: v.number(),
  })
    .index("by_post_id", ["postId"])
    .index("by_author_x_user_id_and_posted_at", ["authorXUserId", "postedAt"])
    .index("by_posted_at", ["postedAt"]),

  // One row per person who mentioned @convex. Only `queued` rows (2 or more
  // mentions in the last 30 days, not on the board) show in the queue.
  mentionCandidates: defineTable({
    xUserId: v.string(),
    handle: v.string(),
    normalizedHandle: v.string(),
    displayName: v.string(),
    profileImageUrl: v.union(v.string(), v.null()),
    bio: v.union(v.string(), v.null()),
    followerCount: v.number(),
    recentMentionCount: v.number(),
    lastMentionAt: v.number(),
    status: v.union(
      v.literal("watching"),
      v.literal("queued"),
      v.literal("added"),
      v.literal("dismissed"),
    ),
    reviewedAt: v.union(v.number(), v.null()),
    updatedAt: v.number(),
  })
    .index("by_x_user_id", ["xUserId"])
    .index("by_status_and_last_mention_at", ["status", "lastMentionAt"]),

  // Singleton (key "convex") tracking the mention scan cursor and health.
  mentionScanState: defineTable({
    key: v.string(),
    targetHandle: v.string(),
    targetXUserId: v.union(v.string(), v.null()),
    sinceId: v.union(v.string(), v.null()),
    firstScannedAt: v.union(v.number(), v.null()),
    lastScannedAt: v.union(v.number(), v.null()),
    lastError: v.union(v.string(), v.null()),
    // Admin settings. Missing `intervalHours` means 6, the recommended
    // schedule. `enabled` is legacy and no longer read; the on/off switch
    // lives in xAutomationSettings.mentionScan.
    enabled: v.optional(v.boolean()),
    intervalHours: v.optional(
      v.union(v.literal(1), v.literal(4), v.literal(6)),
    ),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Singleton (key "board") for the full board X sync. The board freshness
  // label reads lastFinishedRunStartedAt, so a single admin rescan never
  // passes as a board wide update. haltedAt is set when a pass stopped early
  // (spend cap) and cleared when a pass finishes.
  syncRuns: defineTable({
    key: v.string(),
    runStartedAt: v.number(),
    lastFinishedRunStartedAt: v.union(v.number(), v.null()),
    lastFinishedAt: v.union(v.number(), v.null()),
    haltedAt: v.union(v.number(), v.null()),
    haltedReason: v.union(v.string(), v.null()),
    retryCount: v.number(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Singleton (key "x") for automatic X usage. A missing doc means the board
  // refreshes weekly and mention scans are paused, so a fresh deploy reads
  // as little from X as possible until an admin opts in.
  xAutomationSettings: defineTable({
    key: v.string(),
    boardSync: v.union(v.literal("weekly"), v.literal("daily"), v.literal("off")),
    mentionScan: v.boolean(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Singleton (key "board") controlling which metric columns the public
  // leaderboard shows in each mode. Missing doc means everything is visible.
  boardDisplaySettings: defineTable({
    key: v.string(),
    yappersColumns: v.object({
      posts: v.boolean(),
      engagements: v.boolean(),
      impressions: v.boolean(),
    }),
    convexColumns: v.object({
      convexPosts: v.boolean(),
      shareOfPosts: v.boolean(),
      convexImpressions: v.boolean(),
      convexEngagements: v.boolean(),
      weeklyChange: v.boolean(),
    }),
    // Whether the public board shows the Convex mentions pill. Optional so
    // settings saved before the field existed stay valid; missing means true.
    showConvexTab: v.optional(v.boolean()),
    // Whether the public board shows the main Yappers pill. Forks that only
    // run custom group boards can turn it off. Missing means true.
    showYappersTab: v.optional(v.boolean()),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Admin-defined custom groups. Each visible group with at least one active
  // member renders as an extra pill on the public leaderboard.
  groups: defineTable({
    name: v.string(),
    slug: v.string(),
    description: v.optional(v.string()),
    visible: v.boolean(),
    // Internal boards render their pill only for signed-in admins and stay
    // out of the discovery files. Missing means false (public group).
    internal: v.optional(v.boolean()),
    order: v.number(),
    // Optional X List id this group can re-import members from.
    xListId: v.optional(v.string()),
    // Per group column overrides for this board's table. Missing means
    // inherit the global "Yappers view columns" from board settings.
    columns: v.optional(
      v.object({
        posts: v.boolean(),
        engagements: v.boolean(),
        impressions: v.boolean(),
      }),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_slug", ["slug"])
    .index("by_order", ["order"]),

  // Many-to-many join between groups and profiles so one person can appear
  // in several groups without duplicating profile rows.
  groupMemberships: defineTable({
    groupId: v.id("groups"),
    profileId: v.id("profiles"),
    // Muted members stay in the group and still render on its board, but
    // below the divider with no rank. Missing means ranked as usual.
    muted: v.optional(v.boolean()),
    addedAt: v.number(),
  })
    .index("by_group_and_profile", ["groupId", "profileId"])
    .index("by_profile_id", ["profileId"])
    .index("by_group_and_added_at", ["groupId", "addedAt"]),

  // Singleton (key "site") for site branding overrides. Every field is
  // optional; missing fields fall back to the shipped defaults so an
  // untouched deploy renders exactly like production.
  siteSettings: defineTable({
    key: v.string(),
    siteTitle: v.optional(v.string()),
    siteDescription: v.optional(v.string()),
    communityName: v.optional(v.string()),
    boardName: v.optional(v.string()),
    eyebrowText: v.optional(v.string()),
    headerTitle: v.optional(v.string()),
    logoStorageId: v.optional(v.id("_storage")),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Saved Fourthwall product IDs so admins pick instead of pasting.
  giftProductPresets: defineTable({
    label: v.string(),
    fourthwallProductId: v.string(),
    // Filled from Fourthwall's Get Product endpoint when the save is verified.
    // Missing on presets saved before verification existed or when the lookup
    // failed for a network reason.
    productName: v.optional(v.string()),
    thumbnailUrl: v.optional(v.string()),
    createdByUserId: v.id("users"),
    createdAt: v.number(),
  })
    .index("by_created_at", ["createdAt"])
    .index("by_fourthwall_product_id", ["fourthwallProductId"]),

  // Custom badges for leaderboard ranks 1 to 3. Missing rows fall back to the
  // default medal emojis.
  rankBadges: defineTable({
    rank: v.number(),
    kind: v.union(v.literal("emoji"), v.literal("text"), v.literal("image")),
    value: v.string(),
    imageStorageId: v.optional(v.id("_storage")),
    updatedAt: v.number(),
  }).index("by_rank", ["rank"]),

  // Frozen top of a board tab, created when someone posts the board on X.
  // Deduped by board plus a hash of the rows, so repeat posts of an
  // unchanged ranking share one URL. The PNG is rendered once and stored.
  boardShares: defineTable({
    board: v.string(),
    boardLabel: v.string(),
    kind: v.union(v.literal("ranked"), v.literal("legends")),
    metricLabel: v.string(),
    // At most 5 rows (10 for a weekly top 10); bounded by buildShareRows.
    rows: v.array(boardShareRowValidator),
    dataAsOf: v.union(v.number(), v.null()),
    contentHash: v.string(),
    imageStorageId: v.optional(v.id("_storage")),
    // Ranking video an admin rendered in the browser and attached. Served at
    // /v/board/:id.mp4 and announced as og:video on /b/:id.
    videoStorageId: v.optional(v.id("_storage")),
    // X user id of the admin who attached it.
    videoRenderedBy: v.optional(v.string()),
    videoRenderedAt: v.optional(v.number()),
    // Pacific day (YYYY-MM-DD) when the share froze a saved daily ranking
    // instead of the live board. Missing means a live share.
    rankingDay: v.optional(v.string()),
    // "week" marks a weekly top 10 frozen from rankingDay. Missing means a
    // regular top 5 share.
    period: v.optional(v.literal("week")),
  }).index("by_board_and_content_hash", ["board", "contentHash"]),

  // One weekly top 10 per board per week, pointing at its frozen share.
  // Written after the Friday ranking save (or a manual capture) and never
  // pruned, so the archive outlives the 7 day ranking history.
  weeklyTops: defineTable({
    board: v.string(),
    boardLabel: v.string(),
    // Pacific day (YYYY-MM-DD) of the saved ranking the week was frozen from.
    weekOf: v.string(),
    shareId: v.id("boardShares"),
    updatedAt: v.number(),
  })
    .index("by_week_of_and_board", ["weekOf", "board"])
    .index("by_board_and_week_of", ["board", "weekOf"]),

  // One saved ranking per board per Pacific day, written after a full board
  // sync pass and kept for RANKING_HISTORY_DAYS. Light on purpose: the day
  // arrows list these, and the rows live in boardRankingRows.
  boardRankings: defineTable({
    board: v.string(),
    boardLabel: v.string(),
    day: v.string(),
    capturedAt: v.number(),
    // Start of the board pass the numbers came from.
    dataAsOf: v.number(),
    rowCount: v.number(),
    rowsId: v.id("boardRankingRows"),
  })
    .index("by_board_and_day", ["board", "day"])
    .index("by_day", ["day"]),

  // The rows of one saved ranking, read only when someone opens that day.
  // Bounded by BOARD_MAX.
  boardRankingRows: defineTable({
    board: v.string(),
    day: v.string(),
    rows: v.array(boardRankingRowValidator),
  }),

  giftCampaigns: defineTable({
    title: v.string(),
    fourthwallProductId: v.string(),
    fourthwallPackageId: v.union(v.string(), v.null()),
    status: giftCampaignStatus,
    createdByUserId: v.id("users"),
    portalExpiresAt: v.union(v.number(), v.null()),
    lastSyncedAt: v.union(v.number(), v.null()),
    syncError: v.union(v.string(), v.null()),
    // Set when an admin archives the dispatch; archived campaigns leave the
    // sidebar but stay in the Dispatches log until deleted.
    archivedAt: v.optional(v.number()),
    // Optional per-dispatch DM text set at creation. When absent, sends use
    // the hardcoded default message in giftActions.sendGiftDm.
    customDmMessage: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_created_at", ["createdAt"])
    .index("by_status_and_created_at", ["status", "createdAt"]),

  giftRecipients: defineTable({
    campaignId: v.id("giftCampaigns"),
    profileId: v.id("profiles"),
    xUserId: v.string(),
    handle: v.string(),
    displayName: v.string(),
    profileImageUrl: v.union(v.string(), v.null()),
    portalToken: v.string(),
    shareToken: v.string(),
    fourthwallGiftId: v.union(v.string(), v.null()),
    fourthwallUrl: v.union(v.string(), v.null()),
    fourthwallStatus: fourthwallGiftStatus,
    status: giftRecipientStatus,
    consentConfirmedAt: v.number(),
    consentConfirmedByUserId: v.id("users"),
    consentSource: v.optional(
      v.union(v.literal("manual"), v.literal("x_account_activity")),
    ),
    consentEventId: v.optional(v.string()),
    giftNumber: v.optional(v.number()),
    dmSuppressedAt: v.union(v.number(), v.null()),
    dmSuppressionSource: v.optional(
      v.union(v.literal("admin"), v.literal("x_account_activity")),
    ),
    sendAttemptedAt: v.union(v.number(), v.null()),
    sentAt: v.union(v.number(), v.null()),
    xDmEventId: v.union(v.string(), v.null()),
    xDmConversationId: v.union(v.string(), v.null()),
    deliveryError: v.union(v.string(), v.null()),
    openedAt: v.union(v.number(), v.null()),
    revealedAt: v.union(v.number(), v.null()),
    fourthwallClickedAt: v.union(v.number(), v.null()),
    redeemedAt: v.union(v.number(), v.null()),
    revokedAt: v.union(v.number(), v.null()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_portal_token", ["portalToken"])
    .index("by_share_token", ["shareToken"])
    .index("by_campaign_id_and_created_at", ["campaignId", "createdAt"])
    .index("by_campaign_id_and_profile_id", ["campaignId", "profileId"])
    .index("by_fourthwall_gift_id", ["fourthwallGiftId"])
    .index("by_created_at", ["createdAt"])
    .index("by_x_user_id_and_created_at", ["xUserId", "createdAt"])
    .index("by_profile_id_and_created_at", ["profileId", "createdAt"])
    .searchIndex("search_handle", {
      searchField: "handle",
      filterFields: ["campaignId"],
    }),

  // Gift lab links: named Fourthwall gift links for clients, customers, and
  // friends who are not on the board. No profile, no X handle, no DM path.
  // The team copies the link and shares it however they like.
  giftLabLinks: defineTable({
    fullName: v.string(),
    token: v.string(),
    fourthwallProductId: v.string(),
    fourthwallPackageId: v.union(v.string(), v.null()),
    fourthwallGiftId: v.union(v.string(), v.null()),
    fourthwallUrl: v.union(v.string(), v.null()),
    fourthwallStatus: fourthwallGiftStatus,
    status: v.union(
      v.literal("provisioning"),
      v.literal("ready"),
      v.literal("opened"),
      v.literal("revealed"),
      v.literal("redeemed"),
      v.literal("cancelled"),
      v.literal("error"),
    ),
    // null means the link never expires; a number is the hard cutoff.
    expiresAt: v.union(v.number(), v.null()),
    createdByUserId: v.id("users"),
    openedAt: v.union(v.number(), v.null()),
    revealedAt: v.union(v.number(), v.null()),
    fourthwallClickedAt: v.union(v.number(), v.null()),
    redeemedAt: v.union(v.number(), v.null()),
    revokedAt: v.union(v.number(), v.null()),
    syncError: v.union(v.string(), v.null()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_token", ["token"])
    .index("by_created_at", ["createdAt"])
    .index("by_fourthwall_gift_id", ["fourthwallGiftId"]),

  giftIntentStates: defineTable({
    xUserId: v.string(),
    profileId: v.union(v.id("profiles"), v.null()),
    handle: v.union(v.string(), v.null()),
    state: v.union(v.literal("active"), v.literal("suppressed")),
    requestedAt: v.union(v.number(), v.null()),
    stoppedAt: v.union(v.number(), v.null()),
    latestEventId: v.string(),
    latestCommand: v.union(v.literal("gift"), v.literal("stop")),
    consumedGiftEventId: v.optional(v.string()),
    consumedGiftAt: v.optional(v.number()),
    consumedByRecipientId: v.optional(v.id("giftRecipients")),
    updatedAt: v.number(),
  })
    .index("by_x_user_id", ["xUserId"])
    .index("by_updated_at", ["updatedAt"]),

  xAccountActivityEvents: defineTable({
    eventId: v.string(),
    forUserId: v.string(),
    senderXUserId: v.string(),
    recipientXUserId: v.string(),
    command: giftIntentCommand,
    eventCreatedAt: v.union(v.number(), v.null()),
    matchedProfileId: v.union(v.id("profiles"), v.null()),
    consumedByRecipientId: v.optional(v.id("giftRecipients")),
    consumedAt: v.optional(v.number()),
    receivedAt: v.number(),
  })
    .index("by_event_id", ["eventId"])
    .index("by_sender_x_user_id_and_received_at", [
      "senderXUserId",
      "receivedAt",
    ])
    .index("by_received_at", ["receivedAt"]),

  xAccountActivityConfigs: defineTable({
    key: v.string(),
    webhookId: v.string(),
    webhookUrl: v.string(),
    senderXUserId: v.string(),
    registeredAt: v.number(),
    subscribedAt: v.union(v.number(), v.null()),
    lastValidatedAt: v.union(v.number(), v.null()),
    lastEventAt: v.union(v.number(), v.null()),
    lastError: v.union(v.string(), v.null()),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  giftEvents: defineTable({
    campaignId: v.id("giftCampaigns"),
    recipientId: v.id("giftRecipients"),
    type: v.union(
      v.literal("created"),
      v.literal("link_ready"),
      v.literal("send_attempted"),
      v.literal("sent"),
      v.literal("send_failed"),
      v.literal("opened"),
      v.literal("revealed"),
      v.literal("fourthwall_clicked"),
      v.literal("redeemed"),
      v.literal("cancelled"),
      v.literal("suppressed"),
      v.literal("unsuppressed"),
    ),
    source: v.union(
      v.literal("admin"),
      v.literal("x"),
      v.literal("portal"),
      v.literal("fourthwall_webhook"),
      v.literal("fourthwall_sync"),
    ),
    detail: v.union(v.string(), v.null()),
    createdAt: v.number(),
  })
    .index("by_recipient_id_and_created_at", ["recipientId", "createdAt"])
    .index("by_campaign_id_and_created_at", ["campaignId", "createdAt"]),

  giftSenderConnections: defineTable({
    key: v.string(),
    xUserId: v.string(),
    username: v.string(),
    displayName: v.string(),
    encryptedAccessToken: v.string(),
    encryptedRefreshToken: v.union(v.string(), v.null()),
    accessTokenExpiresAt: v.number(),
    scope: v.string(),
    connectedByUserId: v.id("users"),
    connectedAt: v.number(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  giftOAuthStates: defineTable({
    state: v.string(),
    codeVerifier: v.string(),
    adminUserId: v.id("users"),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_state", ["state"])
    .index("by_expires_at", ["expiresAt"]),

  giftWebhookEvents: defineTable({
    provider: v.literal("fourthwall"),
    eventId: v.string(),
    eventType: v.string(),
    giftId: v.union(v.string(), v.null()),
    orderId: v.union(v.string(), v.null()),
    receivedAt: v.number(),
  })
    .index("by_provider_and_event_id", ["provider", "eventId"])
    .index("by_received_at", ["receivedAt"]),
});
