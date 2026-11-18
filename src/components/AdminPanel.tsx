import {
  ArrowClockwiseIcon,
  ArrowUUpLeftIcon,
  CheckCircleIcon,
  CrownSimpleIcon,
  MagnifyingGlassIcon,
  PaperPlaneTiltIcon,
  PauseCircleIcon,
  PlusIcon,
  TrashIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { FormEvent, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { BOARD_MAX } from "../../convex/boardLimits";
import { estimatePassCost, formatUsd } from "../lib/xCost";
import { matchesYapperSearch } from "../lib/yapperSearch";
import { formatSyncTime } from "./formatters";
import { ImportPanel } from "./ImportPanel";
import { SyncSchedulePanel } from "./SyncSchedulePanel";

type Feedback = { tone: "success" | "error" | "info"; message: string } | null;

type RankBadge = FunctionReturnType<typeof api.badges.listRankBadges>[number];
type BadgeRank = 1 | 2 | 3;
type BadgeKind = "emoji" | "text" | "image";

const RESCAN_TOOLTIP =
  "Re-pulls this account's recent posts and rescans them for Convex mentions.";

// One editor per top-3 rank: default medal, custom emoji, short text, or an
// uploaded PNG or SVG stored in Convex file storage.
function BadgeEditor({ badge }: { badge: RankBadge }) {
  const setBadge = useMutation(api.badges.setRankBadge);
  const clearBadge = useMutation(api.badges.clearRankBadge);
  const generateUploadUrl = useMutation(api.badges.generateBadgeUploadUrl);
  const [kind, setKind] = useState<BadgeKind>(
    badge.kind === "image" ? "image" : badge.kind,
  );
  const [value, setValue] = useState(badge.kind === "image" ? "" : badge.value);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Feedback>(null);
  const rank = badge.rank as BadgeRank;

  async function save() {
    setBusy(true);
    setNote(null);
    try {
      if (kind === "image") {
        if (!file) throw new Error("Choose a PNG or SVG file first.");
        const uploadUrl = await generateUploadUrl({});
        const response = await fetch(uploadUrl, {
          method: "POST",
          headers: { "Content-Type": file.type },
          body: file,
        });
        if (!response.ok) throw new Error("The badge upload failed. Try again.");
        const { storageId } = (await response.json()) as {
          storageId: Id<"_storage">;
        };
        await setBadge({ rank, kind: "image", imageStorageId: storageId });
        setFile(null);
      } else {
        await setBadge({ rank, kind, value });
      }
      setNote({ tone: "success", message: `Rank ${rank} badge saved.` });
    } catch (error) {
      setNote({
        tone: "error",
        message: error instanceof Error ? error.message : "Badge save failed.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    setBusy(true);
    setNote(null);
    try {
      await clearBadge({ rank });
      setValue("");
      setFile(null);
      setNote({ tone: "success", message: `Rank ${rank} badge reset to default.` });
    } catch (error) {
      setNote({
        tone: "error",
        message: error instanceof Error ? error.message : "Badge reset failed.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="badge-editor">
      <div className="badge-editor-current">
        {badge.kind === "image" && badge.imageUrl ? (
          <img src={badge.imageUrl} alt={`Rank ${rank} badge`} />
        ) : (
          <span>{badge.value}</span>
        )}
        <small>
          Rank {rank} · {badge.isDefault ? "default" : "custom"}
        </small>
      </div>
      <div className="badge-editor-controls">
        <select
          value={kind}
          onChange={(event) => setKind(event.target.value as BadgeKind)}
          aria-label={`Rank ${rank} badge type`}
        >
          <option value="emoji">Emoji</option>
          <option value="text">Short text</option>
          <option value="image">PNG or SVG</option>
        </select>
        {kind === "image" ? (
          <input
            type="file"
            accept="image/png,image/svg+xml"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            aria-label={`Rank ${rank} badge image`}
          />
        ) : (
          <input
            type="text"
            value={value}
            maxLength={kind === "text" ? 12 : 8}
            placeholder={kind === "emoji" ? "One emoji" : "Up to 12 characters"}
            onChange={(event) => setValue(event.target.value)}
            aria-label={`Rank ${rank} badge value`}
          />
        )}
        <button
          type="button"
          className="icon-text-button"
          disabled={busy}
          title={`Apply this badge to rank ${rank} on the public board`}
          onClick={() => void save()}
        >
          {busy ? "Saving" : "Save"}
        </button>
        <button
          type="button"
          className="icon-text-button"
          disabled={busy || badge.isDefault}
          title={`Put rank ${rank} back to its default badge`}
          onClick={() => void reset()}
        >
          Reset
        </button>
      </div>
      {note ? (
        <p className={`badge-editor-note feedback-${note.tone}`} role="status">
          {note.message}
        </p>
      ) : null}
    </div>
  );
}

type BoardDisplay = FunctionReturnType<typeof api.boardSettings.getBoardDisplay>;

const YAPPERS_COLUMN_LABELS: Array<{
  key: keyof BoardDisplay["yappersColumns"];
  label: string;
}> = [
  { key: "posts", label: "Posts" },
  { key: "engagements", label: "Engagements" },
  { key: "impressions", label: "Impressions (7D)" },
];

const CONVEX_COLUMN_LABELS: Array<{
  key: keyof BoardDisplay["convexColumns"];
  label: string;
}> = [
  { key: "convexPosts", label: "Convex posts (7d)" },
  { key: "shareOfPosts", label: "Share of posts" },
  { key: "convexImpressions", label: "Convex impressions" },
  { key: "convexEngagements", label: "Convex engagement" },
  { key: "weeklyChange", label: "Weekly change" },
];

// Checkmark lists deciding which metric columns the public board shows in the
// Yappers and Convex mentions views. Changes apply to the live board instantly.
function BoardColumnSettings() {
  const display = useQuery(api.boardSettings.getBoardDisplay, {});
  const setDisplay = useMutation(api.boardSettings.setBoardDisplay);
  const [note, setNote] = useState<Feedback>(null);

  async function save(next: BoardDisplay) {
    setNote(null);
    try {
      await setDisplay(next);
    } catch (error) {
      setNote({
        tone: "error",
        message:
          error instanceof Error ? error.message : "Could not save the column settings.",
      });
    }
  }

  if (display === undefined) {
    return <div className="admin-empty">Loading column settings…</div>;
  }

  return (
    <div className="board-column-settings">
      <fieldset>
        <legend>Board tabs</legend>
        <label title="Show or hide the main Yappers pill. Forks that only run custom group boards can turn this off; the board opens on the first remaining pill. At least one visible group must exist before both tabs can be hidden.">
          <input
            type="checkbox"
            checked={display.showYappersTab}
            onChange={(event) =>
              void save({
                ...display,
                showYappersTab: event.target.checked,
              })
            }
          />
          <span>Show the main Yappers tab</span>
        </label>
        <label title="Show or hide the Convex mentions pill on the public board. Forks that do not track Convex mentions can turn this off.">
          <input
            type="checkbox"
            checked={display.showConvexTab}
            onChange={(event) =>
              void save({
                ...display,
                showConvexTab: event.target.checked,
              })
            }
          />
          <span>Show the Convex mentions tab</span>
        </label>
      </fieldset>
      <fieldset>
        <legend>Yappers view columns</legend>
        {YAPPERS_COLUMN_LABELS.map(({ key, label }) => (
          <label key={key} title={`Show or hide the ${label} column on the public board`}>
            <input
              type="checkbox"
              checked={display.yappersColumns[key]}
              onChange={(event) =>
                void save({
                  ...display,
                  yappersColumns: {
                    ...display.yappersColumns,
                    [key]: event.target.checked,
                  },
                })
              }
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>Convex mentions view columns</legend>
        {CONVEX_COLUMN_LABELS.map(({ key, label }) => (
          <label key={key} title={`Show or hide the ${label} column on the public board`}>
            <input
              type="checkbox"
              checked={display.convexColumns[key]}
              onChange={(event) =>
                void save({
                  ...display,
                  convexColumns: {
                    ...display.convexColumns,
                    [key]: event.target.checked,
                  },
                })
              }
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      {note ? (
        <p className={`badge-editor-note feedback-${note.tone}`} role="status">
          {note.message}
        </p>
      ) : null}
    </div>
  );
}

// Board settings live here because the app has no dedicated settings page.
function BoardSettings() {
  const badges = useQuery(api.badges.listRankBadges, {});
  const postDigest = useAction(api.slack.postConvexDigest);
  const [channel, setChannel] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Feedback>(null);

  async function sendDigest() {
    setBusy(true);
    setNote(null);
    try {
      const result = await postDigest({
        channel: channel.trim() || undefined,
      });
      setNote({ tone: result.ok ? "success" : "error", message: result.message });
    } catch (error) {
      setNote({
        tone: "error",
        message: error instanceof Error ? error.message : "The digest failed.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="board-settings" aria-labelledby="board-settings-title">
      <div className="board-settings-heading">
        <p className="section-kicker">Board settings</p>
        <h2 id="board-settings-title">Leaderboard display</h2>
        <p>
          Choose which tabs and columns the public board shows, customize the
          top 3 badges in Convex mentions mode, and post the digest to Slack.
          Slack needs SLACK_BOT_TOKEN and SLACK_DIGEST_CHANNEL in this Convex
          deployment.
        </p>
        <p>
          <Link className="text-link" to="/admin/groups">
            Manage custom groups
          </Link>{" "}
          ·{" "}
          <Link className="text-link" to="/admin/settings">
            Site branding settings
          </Link>
        </p>
      </div>
      <BoardColumnSettings />
      <div className="badge-settings-grid">
        {badges === undefined ? (
          <div className="admin-empty">Loading badges…</div>
        ) : (
          badges.map((badge) => <BadgeEditor key={badge.rank} badge={badge} />)
        )}
      </div>
      <div className="slack-digest-row">
        <input
          type="text"
          value={channel}
          placeholder="#channel override (optional)"
          onChange={(event) => setChannel(event.target.value)}
          aria-label="Slack channel override"
        />
        <button
          type="button"
          className="secondary-button"
          disabled={busy}
          title="Posts the top Convex yappers with rank, handle, post count, impressions, and streak."
          onClick={() => void sendDigest()}
        >
          <PaperPlaneTiltIcon aria-hidden="true" /> {busy ? "Posting" : "Post Slack digest"}
        </button>
      </div>
      {note ? (
        <div className={`feedback-message feedback-${note.tone}`} role="status" aria-live="polite">
          {note.message}
        </div>
      ) : null}
    </section>
  );
}

// Cleans pasted or typed handle input so "@name", " @name ", "x.com/name",
// and full profile links all become a plain handle. The backend normalizes
// again, but this keeps the browser pattern check from blocking the form.
function sanitizeHandleInput(value: string): string {
  let cleaned = value.trim();
  const urlMatch = cleaned.match(/(?:x\.com|twitter\.com)\/(@?[A-Za-z0-9_]+)/i);
  if (urlMatch) {
    cleaned = urlMatch[1];
  }
  return cleaned.replace(/^@+/, "").replace(/[^A-Za-z0-9_]/g, "");
}

export function AdminPanel() {
  const profiles = useQuery(api.profiles.listAdmin, { limit: BOARD_MAX });
  const setup = useQuery(api.profiles.getSetupStatus, {});
  const syncHealth = useQuery(api.profiles.getSyncHealth, {});
  const addProfile = useMutation(api.profiles.add);
  const setActive = useMutation(api.profiles.setActive);
  const setLegend = useMutation(api.profiles.setLegend);
  const removeProfile = useMutation(api.profiles.remove);
  const reviewMembership = useMutation(api.profiles.reviewMembership);
  const refreshOne = useAction(api.xSync.refreshOne);
  const refreshAll = useAction(api.xSync.refreshAll);
  const [handle, setHandle] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  // Join requests waiting on a decision sit at the top, oldest request first,
  // so the admin works the queue in order. Everyone else keeps newest first.
  const shownProfiles = useMemo(() => {
    const matches = (profiles ?? []).filter((profile) => matchesYapperSearch(search, profile));
    const pending = matches
      .filter((profile) => profile.membershipStatus === "pending")
      .sort((left, right) => (left.requestedAt ?? left.addedAt) - (right.requestedAt ?? right.addedAt));
    return [...pending, ...matches.filter((profile) => profile.membershipStatus !== "pending")];
  }, [profiles, search]);
  const searching = search.trim().length > 0;
  // Splits the roster the way the public board does, so the heading explains
  // why its total differs from the hero count.
  const rosterBreakdown = useMemo(() => {
    let onBoard = 0;
    let legends = 0;
    let pending = 0;
    let offBoard = 0;
    for (const profile of profiles ?? []) {
      if (profile.membershipStatus === "pending") pending += 1;
      else if (!profile.active) offBoard += 1;
      else if (profile.legendAt !== undefined) legends += 1;
      else onBoard += 1;
    }
    return { onBoard, legends, pending, offBoard };
  }, [profiles]);
  // Remove is destructive, so the button arms on the first click and only
  // deletes on the second. Any other row action disarms it.
  const [confirmRemoveId, setConfirmRemoveId] = useState<Id<"profiles"> | null>(null);
  // Make legend opens an inline note field on that row; the note becomes the
  // "why they are a legend" copy on their public page.
  const [legendDraftId, setLegendDraftId] = useState<Id<"profiles"> | null>(null);
  const [legendNote, setLegendNote] = useState("");
  const [confirmRefreshAll, setConfirmRefreshAll] = useState(false);
  // Live list price estimate of one full pass, shown before the admin
  // confirms Refresh all boards and next to each schedule option.
  const passCost = useMemo(
    () => (profiles === undefined ? null : estimatePassCost(profiles)),
    [profiles],
  );

  async function submitHandle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy("add");
    setFeedback(null);
    try {
      const result = await addProfile({ handle });
      setHandle("");
      if (setup?.xApiConfigured) {
        const sync = await refreshOne({ profileId: result.profileId });
        setFeedback({
          tone: sync.status === "synced" ? "success" : "error",
          message:
            sync.status === "synced"
              ? `@${sync.handle} was added and synced.`
              : sync.message ?? "The handle was added, but X sync failed.",
        });
      } else {
        setFeedback({
          tone: "success",
          message: result.created
            ? "Handle added to Convex. Add the X key when you are ready to sync metrics."
            : "That handle was already on the board and is active again.",
        });
      }
    } catch (error) {
      setFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : "Could not add this handle.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function toggleProfile(profileId: Id<"profiles">, active: boolean) {
    setBusy(profileId);
    setFeedback(null);
    setConfirmRemoveId(null);
    try {
      await setActive({ profileId, active });
      setFeedback({
        tone: "success",
        message: active ? "Profile returned to the board." : "Profile archived from the board.",
      });
    } catch (error) {
      setFeedback({ tone: "error", message: error instanceof Error ? error.message : "Update failed." });
    } finally {
      setBusy(null);
    }
  }

  // Legend status takes an undefeated champion out of every ranking and opens
  // their public page. Archive hides someone; this celebrates them.
  async function promoteLegend(profileId: Id<"profiles">, profileHandle: string) {
    setBusy(profileId);
    setFeedback(null);
    setConfirmRemoveId(null);
    try {
      const result = await setLegend({
        profileId,
        legend: true,
        note: legendNote.trim() || undefined,
      });
      setLegendDraftId(null);
      setLegendNote("");
      setFeedback({
        tone: "success",
        message: `@${profileHandle} is a legend, retired undefeated. Their page is live at ${result.pagePath}.`,
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : "Could not make them a legend.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function demoteLegend(profileId: Id<"profiles">, profileHandle: string) {
    setBusy(profileId);
    setFeedback(null);
    setConfirmRemoveId(null);
    try {
      await setLegend({ profileId, legend: false });
      setLegendDraftId(null);
      setLegendNote("");
      setFeedback({
        tone: "success",
        message: `@${profileHandle} is back in the running. Their legend page is closed.`,
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : "Could not bring them back.",
      });
    } finally {
      setBusy(null);
    }
  }

  // First click arms the confirm state; second click deletes the profile and
  // its snapshot history for good. Gift history keeps its own name copies.
  async function removeHandle(profileId: Id<"profiles">, profileHandle: string) {
    if (confirmRemoveId !== profileId) {
      setConfirmRemoveId(profileId);
      setFeedback({
        tone: "info",
        message: `Press Confirm to permanently remove @${profileHandle} and their board history. Archive instead if you may want them back.`,
      });
      return;
    }
    setBusy(profileId);
    setFeedback(null);
    try {
      await removeProfile({ profileId });
      setFeedback({
        tone: "success",
        message: `@${profileHandle} was removed from the board for good.`,
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : "Remove failed.",
      });
    } finally {
      setBusy(null);
      setConfirmRemoveId(null);
    }
  }

  async function syncProfile(profileId: Id<"profiles">) {
    setBusy(profileId);
    setFeedback(null);
    setConfirmRemoveId(null);
    try {
      const result = await refreshOne({ profileId });
      setFeedback({
        tone: result.status === "synced" ? "success" : "error",
        message:
          result.status === "synced"
            ? `@${result.handle} synced ${result.impressions.toLocaleString("en-US")} impressions.`
            : result.message ?? "Sync failed.",
      });
    } catch (error) {
      setFeedback({ tone: "error", message: error instanceof Error ? error.message : "Sync failed." });
    } finally {
      setBusy(null);
    }
  }

  // A full pass costs real X money, so the button arms on the first click
  // with the estimate and only runs on the second.
  async function syncEveryone() {
    if (!confirmRefreshAll) {
      setConfirmRefreshAll(true);
      setFeedback({
        tone: "info",
        message: `Press Confirm to refresh every board and group now. This reads every active profile and their last 7 days of posts from X${passCost !== null ? `, about ${formatUsd(passCost)} at list prices` : ""}. Posts already read today are not billed twice.`,
      });
      return;
    }
    setConfirmRefreshAll(false);
    setBusy("all");
    setFeedback(null);
    try {
      const result = await refreshAll({});
      const rateLimited = result.haltedReason !== null && /rate limit/i.test(result.haltedReason);
      setFeedback({
        tone: result.failed > 0 ? "info" : "success",
        message: result.missingKey
          ? "Add X_BEARER_TOKEN to Convex before refreshing."
          : result.haltedReason
            ? `The refresh stopped after ${result.processed} profile${result.processed === 1 ? "" : "s"}: ${result.haltedReason}${rateLimited ? "" : " Check the X developer console billing cycle cap."} Everyone else keeps their last synced numbers${result.retryScheduled ? `, and the board retries in ${rateLimited ? "16 minutes" : "2 hours"}` : ""}.`
            : `Refreshed ${result.synced} of ${result.processed} active profiles${result.failed ? `; ${result.failed} need attention` : ""}.${result.remainderScheduled ? " The rest of the board is refreshing in the background." : ""}`,
      });
    } catch (error) {
      setFeedback({ tone: "error", message: error instanceof Error ? error.message : "Refresh failed." });
    } finally {
      setBusy(null);
    }
  }

  async function review(profileId: Id<"profiles">, decision: "approved" | "rejected") {
    setBusy(profileId);
    setFeedback(null);
    setConfirmRemoveId(null);
    try {
      await reviewMembership({ profileId, decision });
      setFeedback({
        tone: "success",
        message:
          decision === "approved"
            ? "Join request approved. Their numbers are syncing now."
            : "Join request declined.",
      });
    } catch (error) {
      setFeedback({ tone: "error", message: error instanceof Error ? error.message : "Review failed." });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="admin-page">
      <section className="admin-intro">
        <div>
          <p className="eyebrow">Board operations</p>
          <h1>Curate the Convex signal.</h1>
          <p>Add people by X handle, pause profiles, and refresh public seven-day metrics.</p>
        </div>
        <div className="security-banner" role="note">
          <CheckCircleIcon aria-hidden="true" />
          <div>
            <strong>Convex Auth protected</strong>
            <span>Every admin read, write, import, and manual sync checks the X user ID allowlist.</span>
          </div>
          {/* Gift studio, Setup guide, and Sign out moved to the site header. */}
        </div>
      </section>

      <section className="admin-grid">
        <form className="add-handle-panel" onSubmit={submitHandle}>
          <p className="section-kicker">Add to the board</p>
          <label htmlFor="handle">X handle</label>
          <div className="handle-input-row">
            <span aria-hidden="true">@</span>
            <input
              id="handle"
              value={handle}
              onChange={(event) => setHandle(sanitizeHandleInput(event.target.value))}
              placeholder="jamesacowling"
              autoComplete="off"
              required
              pattern="[A-Za-z0-9_]{1,50}"
            />
            <button type="submit" disabled={busy === "add"} title="Add this X handle to the board right away">
              <PlusIcon aria-hidden="true" /> {busy === "add" ? "Adding" : "Add person"}
            </button>
          </div>
          <p className="field-help">The handle is saved immediately. X profile data syncs only when its backend key is configured.</p>
        </form>

        <div className="readiness-panel">
          <p className="section-kicker">Integration status</p>
          <div className="readiness-row">
            {setup?.xApiConfigured ? <CheckCircleIcon aria-hidden="true" /> : <WarningCircleIcon aria-hidden="true" />}
            <span><strong>X API</strong>{setup?.xApiConfigured ? "Ready to sync" : "Key not configured"}</span>
          </div>
          <div className="readiness-row">
            {setup?.authEnabled && setup.adminAllowlistConfigured ? <CheckCircleIcon aria-hidden="true" /> : <WarningCircleIcon aria-hidden="true" />}
            <span><strong>Convex Auth</strong>{setup?.authEnabled && setup.adminAllowlistConfigured ? "X login and allowlist ready" : "Finish X login or allowlist setup"}</span>
          </div>
          {/* Full board pass state. A halted pass leaves rows marked synced,
              so this is where a spend cap stop shows up. */}
          {syncHealth ? (
            <div className="readiness-row">
              {syncHealth.haltedAt !== null ? <WarningCircleIcon aria-hidden="true" /> : <CheckCircleIcon aria-hidden="true" />}
              <span>
                <strong>Board sync</strong>
                {syncHealth.haltedAt !== null
                  ? `Stopped by X ${formatSyncTime(syncHealth.haltedAt)}: ${syncHealth.haltedReason ?? "request refused."} Retries in ${syncHealth.haltedReason && /rate limit/i.test(syncHealth.haltedReason) ? "16 minutes" : "2 hours"}, or press Refresh all boards.`
                  : syncHealth.boardSyncedAt !== null
                    ? `Last full pass ${formatSyncTime(syncHealth.boardSyncedAt)}`
                    : "No full pass tracked yet"}
              </span>
            </div>
          ) : null}
          {/* Setup guide link hidden for now; the page still lives at /admin/setup.
          <Link className="text-link" to="/admin/setup">Open setup guide</Link> */}
        </div>
      </section>

      <ImportPanel xApiConfigured={Boolean(setup?.xApiConfigured)} />

      <BoardSettings />

      <SyncSchedulePanel passCost={passCost} />

      {feedback ? (
        <div className={`feedback-message feedback-${feedback.tone}`} role="status" aria-live="polite">
          {feedback.message}
        </div>
      ) : null}

      <section className="admin-list" aria-labelledby="managed-people-title">
        <div className="admin-list-heading">
          <div>
            <p className="eyebrow">Friends on the board</p>
            <h2 id="managed-people-title">
              {profiles === undefined
                ? "— profiles"
                : searching
                  ? `${shownProfiles.length} of ${profiles.length} profiles`
                  : `${profiles.length} profiles`}
            </h2>
            {profiles !== undefined ? (
              <p
                className="admin-list-breakdown"
                title="On the board matches the homepage count. Off the board covers archived and declined profiles."
              >
                {rosterBreakdown.pending > 0 ? (
                  <span className="admin-list-breakdown-pending">
                    {rosterBreakdown.pending} waiting for review
                  </span>
                ) : null}
                <span>{rosterBreakdown.onBoard} on the board</span>
                <span>{rosterBreakdown.legends} {rosterBreakdown.legends === 1 ? "legend" : "legends"}</span>
                <span>{rosterBreakdown.offBoard} off the board</span>
                {profiles.length >= BOARD_MAX ? <span>Showing the newest {BOARD_MAX}</span> : null}
              </p>
            ) : null}
          </div>
          <div className="admin-list-heading-actions">
            <div className="gift-ledger-search">
              <MagnifyingGlassIcon aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search a person or @handle"
                aria-label="Search friends on the board by name or X handle"
                title="Type a name or handle to filter this list"
              />
            </div>
            <button
              type="button"
              className="secondary-button"
              disabled={!setup?.xApiConfigured || busy === "all" || !profiles?.some((profile) => profile.active)}
              title="Refreshes the Yappers board, Convex mentions, and every group in one pass: re-pulls every active account's recent posts and rescans them for Convex mentions. Asks to confirm first."
              onClick={() => void syncEveryone()}
            >
              <ArrowClockwiseIcon aria-hidden="true" />{" "}
              {busy === "all"
                ? "Refreshing"
                : confirmRefreshAll
                  ? "Confirm refresh"
                  : "Refresh all boards"}
            </button>
          </div>
        </div>

        <div className="admin-rows">
          {profiles === undefined ? (
            <div className="admin-empty">Loading Convex data…</div>
          ) : profiles.length === 0 ? (
            <div className="admin-empty">Add the first real X handle above. The public board will update in realtime.</div>
          ) : shownProfiles.length === 0 ? (
            <div className="admin-empty">No yappers match that search.</div>
          ) : (
            shownProfiles.map((profile) => (
              <article
                className={`admin-row${profile.membershipStatus === "pending" ? " admin-row--pending" : ""}`}
                key={profile._id}
              >
                <div className="admin-identity">
                  <span className={`status-dot status-${profile.syncStatus}`} aria-hidden="true" />
                  <span>
                    {profile.membershipStatus === "pending" ? (
                      <span className="admin-review-tag">
                        Waiting for review
                        {profile.requestedAt !== undefined ? ` · asked ${formatSyncTime(profile.requestedAt)}` : ""}
                      </span>
                    ) : null}
                    <strong>{profile.displayName}</strong>
                    <a href={`https://x.com/${profile.handle}`} target="_blank" rel="noreferrer noopener">@{profile.handle}</a>
                  </span>
                </div>
                <div className="admin-sync-meta">
                  <strong>
                    {profile.membershipStatus ?? "approved"} · {profile.syncStatus}
                    {profile.legendAt !== undefined ? " · legend" : ""}
                  </strong>
                  <span>{profile.syncError ?? formatSyncTime(profile.lastSyncedAt)}</span>
                </div>
                <div className="admin-actions">
                  {profile.membershipStatus === "pending" ? (
                    <>
                      <button
                        type="button"
                        className="icon-text-button"
                        disabled={busy === profile._id}
                        title="Approve this join request and show them on the public board"
                        onClick={() => review(profile._id, "approved")}
                      >
                        <CheckCircleIcon aria-hidden="true" /> Approve
                      </button>
                      <button
                        type="button"
                        className="icon-text-button"
                        disabled={busy === profile._id}
                        title="Decline this join request; they stay off the public board"
                        onClick={() => review(profile._id, "rejected")}
                      >
                        <PauseCircleIcon aria-hidden="true" /> Decline
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    className="icon-text-button"
                    disabled={!profile.active || !setup?.xApiConfigured || busy === profile._id}
                    title={RESCAN_TOOLTIP}
                    onClick={() => syncProfile(profile._id)}
                  >
                    <ArrowClockwiseIcon aria-hidden="true" /> Rescan
                  </button>
                  <button
                    type="button"
                    className="icon-text-button"
                    disabled={busy === profile._id}
                    title={
                      profile.active
                        ? "Hide this person from the public board without deleting their history"
                        : "Put this person back on the public board"
                    }
                    onClick={() => toggleProfile(profile._id, !profile.active)}
                  >
                    {profile.active ? <PauseCircleIcon aria-hidden="true" /> : <CheckCircleIcon aria-hidden="true" />}
                    {profile.active ? "Archive" : "Restore"}
                  </button>
                  {profile.legendAt !== undefined ? (
                    <>
                      <a
                        className="icon-text-button"
                        href={`/legends/${profile.normalizedHandle}`}
                        target="_blank"
                        rel="noreferrer noopener"
                        title="Open the public legend page for this person"
                      >
                        <CrownSimpleIcon aria-hidden="true" /> Legend page
                      </a>
                      <button
                        type="button"
                        className="icon-text-button"
                        disabled={busy === profile._id}
                        title="Put them back in the rankings and close their legend page"
                        onClick={() => void demoteLegend(profile._id, profile.handle)}
                      >
                        <ArrowUUpLeftIcon aria-hidden="true" /> Back to the board
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="icon-text-button"
                      disabled={!profile.active || busy === profile._id}
                      title={
                        profile.active
                          ? "Retire them undefeated: out of every ranking, with a public legend page to share"
                          : "Restore them to the board before making them a legend"
                      }
                      onClick={() => {
                        setConfirmRemoveId(null);
                        setLegendNote(profile.legendNote ?? "");
                        setLegendDraftId(
                          legendDraftId === profile._id ? null : profile._id,
                        );
                      }}
                    >
                      <CrownSimpleIcon aria-hidden="true" />{" "}
                      {legendDraftId === profile._id ? "Cancel" : "Make legend"}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`icon-text-button${confirmRemoveId === profile._id ? " danger" : ""}`}
                    disabled={busy === profile._id}
                    title={
                      confirmRemoveId === profile._id
                        ? `Permanently delete @${profile.handle} and their board history. This cannot be undone.`
                        : "Remove this person from the board for good, including their history"
                    }
                    onClick={() => void removeHandle(profile._id, profile.handle)}
                  >
                    <TrashIcon aria-hidden="true" />
                    {confirmRemoveId === profile._id ? "Confirm" : "Remove"}
                  </button>
                </div>
                {legendDraftId === profile._id ? (
                  <form
                    className="admin-legend-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void promoteLegend(profile._id, profile.handle);
                    }}
                  >
                    <label htmlFor={`legend-note-${profile._id}`}>
                      Why is @{profile.handle} a legend?
                    </label>
                    <div className="handle-input-row">
                      <input
                        id={`legend-note-${profile._id}`}
                        value={legendNote}
                        maxLength={400}
                        placeholder="Held number one so long we had to hang the jersey."
                        onChange={(event) => setLegendNote(event.target.value)}
                      />
                      <button
                        type="submit"
                        disabled={busy === profile._id}
                        title="Make them a legend and publish the page"
                      >
                        <CrownSimpleIcon aria-hidden="true" />{" "}
                        {busy === profile._id ? "Publishing" : "Make legend and publish"}
                      </button>
                    </div>
                    <p className="field-help">
                      This line goes on the public page at /legends/{profile.normalizedHandle},
                      which is built to share on X. They leave every ranking, join the Legends
                      pill, and keep their profile and history.
                    </p>
                  </form>
                ) : null}
              </article>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
