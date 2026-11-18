import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../convex/_generated/api";
import { formatDayLabel } from "../../convex/rankingDays";
import {
  type BoardSyncMode,
  boardScheduleLabel,
  boardSyncTimeLabel,
  nextBoardSyncDay,
} from "../../convex/syncSchedule";
import { estimateMonthlyCost, formatUsd } from "../lib/xCost";

type Feedback = { tone: "success" | "error"; message: string } | null;

const MODE_OPTIONS: Array<{ mode: BoardSyncMode; label: string; hint: string }> = [
  {
    mode: "weekly",
    label: "Weekly (recommended)",
    hint: "One full pass every Friday afternoon, right before the weekly top 10 is saved.",
  },
  {
    mode: "daily",
    label: "Daily",
    hint: "A full pass every morning. Seven times the X reads of weekly.",
  },
  {
    mode: "off",
    label: "Paused",
    hint: "No automatic passes. Refresh all boards and group Rescan still work.",
  },
];

// Admin switch for the automatic board refresh. Saves instantly; the hourly
// cron reads it on its next tick and the public site copy follows it live.
export function SyncSchedulePanel({ passCost }: { passCost: number | null }) {
  const settings = useQuery(api.xAutomation.getSettings, {});
  const setBoardSync = useMutation(api.xAutomation.setBoardSync);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<Feedback>(null);
  const [openedAt] = useState(() => Date.now());

  async function save(mode: BoardSyncMode) {
    setSaving(true);
    setNote(null);
    try {
      await setBoardSync({ boardSync: mode });
      setNote({
        tone: "success",
        message:
          mode === "off"
            ? "Automatic refresh is paused. The board keeps its last numbers."
            : `The board now refreshes ${boardScheduleLabel(mode)?.toLowerCase()}.`,
      });
    } catch (error) {
      setNote({
        tone: "error",
        message: error instanceof Error ? error.message : "Could not save the schedule.",
      });
    } finally {
      setSaving(false);
    }
  }

  if (settings === undefined) {
    return <div className="admin-empty">Loading refresh schedule…</div>;
  }

  const nextDay = nextBoardSyncDay(settings.boardSync, openedAt);
  const nextTime = boardSyncTimeLabel(settings.boardSync);

  return (
    <section className="board-settings" aria-labelledby="sync-schedule-title">
      <div className="board-settings-heading">
        <p className="section-kicker">X usage</p>
        <h2 id="sync-schedule-title">Refresh schedule</h2>
        <p>
          Every full pass reads each active profile and their last 7 days of posts from X.
          {passCost !== null
            ? ` At X list prices one pass costs about ${formatUsd(passCost)} right now.`
            : null}{" "}
          {nextDay && nextTime
            ? `Next automatic refresh ${formatDayLabel(nextDay)} at ${nextTime}.`
            : "No automatic refresh is scheduled."}
        </p>
        <p>
          Mention scans are {settings.mentionScan ? "on" : "paused"}.{" "}
          <Link className="text-link" to="/admin/queue">
            Mention queue settings
          </Link>
        </p>
      </div>
      <div className="board-column-settings">
        <fieldset disabled={saving}>
          <legend>Automatic refresh</legend>
          {MODE_OPTIONS.map((option) => (
            <label key={option.mode} title={option.hint}>
              <input
                type="radio"
                name="board-sync-mode"
                checked={settings.boardSync === option.mode}
                onChange={() => void save(option.mode)}
              />
              <span>
                {option.label}
                {option.mode !== "off" ? ` · ${boardScheduleLabel(option.mode)}` : ""}
                {passCost !== null && option.mode !== "off"
                  ? ` · about ${formatUsd(estimateMonthlyCost(passCost, option.mode))} per 30 days`
                  : ""}
              </span>
            </label>
          ))}
          <p className="queue-settings-hint">
            {MODE_OPTIONS.find((option) => option.mode === settings.boardSync)?.hint}
          </p>
        </fieldset>
      </div>
      {note ? (
        <div className={`feedback-message feedback-${note.tone}`} role="status" aria-live="polite">
          {note.message}
        </div>
      ) : null}
    </section>
  );
}
