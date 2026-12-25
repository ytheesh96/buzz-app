// Quota recovery in the Self-hosted Agents settings: auto-resume (on by default)
// after a usage-limit reset, an optional backup runtime (failover with
// automatic switchback), and a live status card with "Try now" and
// "Don't continue". The native runner does the work (server/runner/recovery).
import {
  EMPTY_RECOVERY,
  isCustomRuntime,
  normalizeRecoveryDraft,
  runtimeTitle,
  runtimesFrom,
} from "./config.js";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Switch } from "../../shared/design-system/ui/Switch";
import { pushes, watchOrPoll, whileVisible } from "./visible.js";
import { modelChoices, profileOptions, useModels, useProfiles } from "./ui.js";

export { EMPTY_RECOVERY, normalizeRecoveryDraft };
const POLL_MS = 15_000;

export function recoveryChanged(a, b) {
  const x = normalizeRecoveryDraft(a);
  const y = normalizeRecoveryDraft(b);
  return (
    x.autoResume !== y.autoResume ||
    x.backupRuntime !== y.backupRuntime ||
    x.backupModel.trim() !== y.backupModel.trim() ||
    x.backupProfile !== y.backupProfile
  );
}

/** What a save sends: only what changed here, the backup as one choice. */
export function recoveryPatch(a, b) {
  const x = normalizeRecoveryDraft(a);
  const y = normalizeRecoveryDraft(b);
  const { autoResume, ...backup } = x;
  return {
    ...(autoResume !== y.autoResume ? { autoResume } : {}),
    ...(recoveryChanged({ ...x, autoResume: y.autoResume }, y) ? backup : {}),
  };
}

/**
 * Backup choices: "None" plus the allowed runtimes other than the primary,
 * from the machine's own list. A custom runtime can be a primary but never a
 * backup (buzz-host fails over only to Claude Code, Hermes or Antigravity).
 */
export function backupOptions({ primary, serverInfo } = {}) {
  const allowed =
    serverInfo?.role === "guest" &&
    Array.isArray(serverInfo.limits?.allowedRuntimes) &&
    serverInfo.limits.allowedRuntimes.length
      ? new Set(serverInfo.limits.allowedRuntimes)
      : null;
  const runtimes = runtimesFrom(serverInfo).filter(
    (r) =>
      r.id !== primary &&
      !isCustomRuntime(r.id) &&
      (!allowed || allowed.has(r.id)),
  );
  return [
    { value: "", label: "Nothing, wait for the reset" },
    ...runtimes.map((r) => ({ value: r.id, label: r.title })),
  ];
}

/** "8:00 PM" today, else "Dec 2, 8:00 PM" (local time). */
export function formatResetClock(ms, now = Date.now(), timeZone) {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  try {
    return date.toLocaleString("en-US", {
      ...(timeZone ? { timeZone } : {}),
      ...(sameDay ? {} : { month: "short", day: "numeric" }),
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return date.toISOString();
  }
}

/** "in 2h 15m", "in 45s", "now". */
export function formatResetRelative(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return "";
  let left = Math.round((ms - now) / 1000);
  if (left <= 0) return "now";
  const d = Math.floor(left / 86_400);
  left -= d * 86_400;
  const hr = Math.floor(left / 3_600);
  left -= hr * 3_600;
  const m = Math.floor(left / 60);
  const s = left - m * 60;
  const parts = d
    ? [`${d}d`, hr && `${hr}h`]
    : hr
      ? [`${hr}h`, m && `${m}m`]
      : m
        ? [`${m}m`]
        : [`${s}s`];
  return `in ${parts.filter(Boolean).join(" ")}`;
}

const holdName = (hold) => {
  const [runtime, kind, rest] = String(hold?.holdKey ?? "").split(":");
  const title = runtimeTitle(hold?.runtime || runtime);
  if (kind === "family" && rest)
    return `${title} (${rest === "shared" ? "Claude/GPT models" : rest})`;
  if (kind === "model" && rest)
    return `${title} (${rest.replace(/^seven_day_/, "")} weekly)`;
  if (runtime === "hermes" && rest && rest !== "engine")
    return `${title} (${rest})`;
  return title;
};

/**
 * The live badge and detail lines: `{ tone: "ok"|"warning"|"info"|"muted",
 * label, lines, active, holds, pending, failovers }`.
 */
export function summarizeRecoveryStatus(status, now = Date.now()) {
  if (!status)
    return {
      tone: "muted",
      label: "…",
      lines: [],
      active: false,
      holds: [],
      pending: [],
      failovers: [],
    };
  const settings = normalizeRecoveryDraft(status.settings);
  const holds = (status.holds ?? []).filter(
    (hold) => hold.active !== false && (hold.nextProbeAtMs ?? 0) > now,
  );
  const pending = status.pendingResumes ?? [];
  const failovers = status.failovers ?? [];
  const active = holds.length > 0 || pending.length > 0 || failovers.length > 0;
  const lines = [];
  for (const hold of holds) {
    const when = hold.resetsAtMs
      ? `resets ${formatResetClock(hold.resetsAtMs, now)} (${formatResetRelative(hold.resetsAtMs, now)})`
      : hold.exhausted
        ? "stopped trying to continue"
        : "no reset time given";
    lines.push(`${holdName(hold)} at its usage limit · ${when}`);
  }
  for (const failover of failovers) {
    lines.push(
      `${failover.channelId ? "A chat" : "Chat"} on ${runtimeTitle(failover.backup?.runtime)} until ${runtimeTitle(failover.primary?.runtime)} resets`,
    );
  }
  if (pending.length) {
    const next = Math.min(...pending.map((entry) => entry.resumeAtMs));
    lines.push(
      `${pending.length} conversation${pending.length === 1 ? "" : "s"} will continue ${formatResetRelative(next, now)}`,
    );
  }
  let tone = "ok";
  let label = "Ready";
  if (failovers.length) {
    tone = "warning";
    label = `Using ${runtimeTitle(failovers[0].backup?.runtime)}`;
  } else if (holds.length) {
    tone = "warning";
    label = "Limit reached";
  } else if (pending.length) {
    tone = "info";
    label = `${pending.length} waiting to continue`;
  } else if (settings.autoResume === false && !settings.backupRuntime) {
    tone = "muted";
    label = "Off";
  }
  return { tone, label, lines, active, holds, pending, failovers };
}

/** Nothing to redraw: the same status, whose times still read as they did when it was drawn. */
const looksTheSame = (drawn, status) =>
  !drawn.error &&
  JSON.stringify(drawn.status) === JSON.stringify(status) &&
  JSON.stringify(summarizeRecoveryStatus(status, drawn.shownAt)) ===
    JSON.stringify(summarizeRecoveryStatus(status));

/**
 * `recovery.status` for an agent: loaded once, and again whenever buzz-host
 * pushes a change. While something is held, queued or failed over, its times
 * are redrawn every 15s (re-read then, on a buzz-host that doesn't push).
 */
export function useRecoveryStatus(React, client, pubkey, enabled = true) {
  const [state, setState] = React.useState({ status: undefined, error: "" });
  const read = React.useRef(() => {});
  React.useEffect(() => {
    if (!enabled || !pubkey) return undefined;
    let controller;
    read.current = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      client.call("recovery.status", { pubkey }, { signal }).then(
        (status) =>
          !signal.aborted &&
          setState((prev) =>
            looksTheSame(prev, status)
              ? prev
              : { status, error: "", shownAt: Date.now() },
          ),
        (e) =>
          !signal.aborted &&
          setState((prev) => ({ ...prev, error: String(e.message ?? e) })),
      );
    };
    read.current();
    return () => {
      controller.abort();
      read.current = () => {};
    };
  }, [client, pubkey, enabled]);
  React.useEffect(() => {
    if (!enabled || !pubkey) return undefined;
    return watchOrPoll(client, {
      topics: ["recovery"],
      pubkey,
      refresh: () => read.current(),
      everyMs: Number.POSITIVE_INFINITY,
    });
  }, [client, pubkey, enabled]);
  const active = summarizeRecoveryStatus(state.status).active;
  React.useEffect(() => {
    if (!enabled || !active) return undefined;
    return whileVisible(() => {
      if (!pushes(client, { pubkey })) return read.current();
      setState((prev) =>
        !prev.status || looksTheSame(prev, prev.status)
          ? prev
          : { ...prev, shownAt: Date.now() },
      );
    }, POLL_MS);
  }, [client, pubkey, enabled, active]);
  return {
    ...state,
    refresh: () => read.current(),
    setStatus: (status) => setState({ status, error: "" }),
  };
}

const AUTO_SUBTITLE =
  "Picks up interrupted replies by itself. It won't if you send a message, run /stop or switch models first.";
const BACKUP_SUBTITLE = "The agent switches back when the limit resets.";

/**
 * The "Usage limits" rows for Buzz's agentUi: the auto-resume switch, the
 * backup runtime, and (with a backup) its Hermes profile and model.
 * `draft` is the whole agent draft; `onChange(quotaRecovery)`.
 */
export function QuotaRecoveryRows({
  React,
  ui,
  client,
  draft,
  onChange,
  disabled,
  serverInfo,
  machineId = "",
}) {
  const h = React.createElement;
  const value = normalizeRecoveryDraft(draft.quotaRecovery, draft.runtime);
  const isGuest = serverInfo?.role === "guest";
  const hostRunner = (draft.runner || "host") === "host";
  const hermesBackup =
    value.backupRuntime === "hermes" && hostRunner && !isGuest;
  const { profiles, error: profileError } = useProfiles(
    React,
    client,
    hermesBackup,
    machineId,
  );
  const one = (options) => [{ label: "", options }];
  const set = (patch) =>
    onChange(normalizeRecoveryDraft({ ...value, ...patch }, draft.runtime));
  return h(
    React.Fragment,
    null,
    h(ui.PreferenceRow, {
      title: "Continue when the limit resets",
      subtitle: AUTO_SUBTITLE,
      trailing: h(Switch, {
        checked: value.autoResume,
        "aria-label": "Continue when the limit resets",
        disabled,
        onCheckedChange: (autoResume) => set({ autoResume }),
      }),
    }),
    h(ui.Select, {
      label: "If the usage limit is reached, use",
      variant: "preference",
      value: value.backupRuntime,
      disabled,
      description: BACKUP_SUBTITLE,
      groups: one(backupOptions({ primary: draft.runtime, serverInfo })),
      onValueChange: (backupRuntime) =>
        set({ backupRuntime, backupModel: "", backupProfile: "" }),
    }),
    hermesBackup &&
      h(ui.Select, {
        label: "Backup Hermes profile",
        variant: "preference",
        value: value.backupProfile,
        disabled: disabled || profiles === undefined,
        ...(profileError
          ? { description: `Profile list unavailable: ${profileError}` }
          : {}),
        groups: one(profileOptions(profiles, value.backupProfile)),
        onValueChange: (backupProfile) =>
          set({ backupProfile, backupModel: "" }),
      }),
    value.backupRuntime &&
      h(BackupModelPicker, {
        key: `${value.backupRuntime}:${value.backupProfile}`,
        React,
        ui,
        client,
        runtime: value.backupRuntime,
        profile: hermesBackup ? value.backupProfile : "",
        machineId,
        value: value.backupModel,
        disabled,
        onChange: (backupModel) => set({ backupModel }),
      }),
  );
}

/** The backup runtime's model list (loaded only once a backup is chosen). */
function BackupModelPicker({
  React,
  ui,
  client,
  runtime,
  profile,
  machineId,
  value,
  disabled,
  onChange,
}) {
  const { models, error } = useModels(
    React,
    client,
    runtime,
    profile,
    machineId,
  );
  const choice = modelChoices(models);
  return React.createElement(ui.ModelPicker, {
    label: "Backup model",
    models: choice.models,
    groupByFamily: choice.byFamily,
    value,
    allowCustomModel: true,
    defaultLabel: "Harness default",
    defaultDescription: `The model ${runtimeTitle(runtime)} uses on the machine`,
    loading: models === undefined,
    disabled,
    ...(error ? { description: `Model list unavailable: ${error}` } : {}),
    onChange,
  });
}

const BADGE_TONE = {
  ok: "success",
  warning: "warning",
  info: "neutral",
  muted: "neutral",
};

/** Live status: a badge, what is held / failed over / queued, and the two actions. `compact` for the Identity banner. */
export function RecoveryStatusCard({
  React,
  ui,
  status,
  error = "",
  busy = "",
  onReleaseHold,
  onCancelResumes,
  onRefresh,
  compact = false,
  now = Date.now(),
}) {
  const h = React.createElement;
  const summary = summarizeRecoveryStatus(status, now);
  if (compact && !summary.active) return null;
  const { Button } = ui;
  const badge = h(Badge, { tone: BADGE_TONE[summary.tone] }, summary.label);
  const rows = [];
  rows.push(
    h(ui.PreferenceRow, {
      key: "badge",
      title: compact ? "Usage limit" : "Status",
      subtitle:
        error ||
        (summary.lines.length
          ? summary.lines.join(" · ")
          : status?.live === false
            ? "The agent isn't running; showing its saved state."
            : "No usage limits right now."),
      trailing: compact
        ? badge
        : h(
            "span",
            {
              style: {
                display: "inline-flex",
                gap: "var(--space-2)",
                alignItems: "center",
              },
            },
            badge,
            onRefresh &&
              h(
                Button,
                {
                  size: "sm",
                  type: "button",
                  disabled: Boolean(busy),
                  onClick: onRefresh,
                },
                "Refresh",
              ),
          ),
    }),
  );
  if (summary.holds.length || summary.failovers.length) {
    rows.push(
      h(ui.PreferenceRow, {
        key: "primary",
        title: "Try again now",
        subtitle:
          "Use the agent's own harness for the next reply, without waiting for the reset.",
        trailing: h(
          Button,
          {
            size: "sm",
            type: "button",
            disabled: Boolean(busy),
            onClick: () => onReleaseHold?.(),
          },
          busy === "release" ? "Trying…" : "Try now",
        ),
      }),
    );
  }
  if (summary.pending.length) {
    rows.push(
      h(ui.PreferenceRow, {
        key: "cancel",
        title: "Waiting to continue",
        subtitle: `${summary.pending.length} conversation${summary.pending.length === 1 ? "" : "s"} will continue when the limit resets.`,
        trailing: h(
          Button,
          {
            size: "sm",
            type: "button",
            disabled: Boolean(busy),
            onClick: () => onCancelResumes?.(),
          },
          busy === "cancel" ? "Cancelling…" : "Don't continue",
        ),
      }),
    );
  }
  return h(ui.SettingsGroup, null, ...rows);
}

/** Actions for the card: release every hold / cancel every resume, then re-read. */
export function recoveryActions({
  client,
  pubkey,
  recovery,
  setBusy,
  setError,
}) {
  const run = (label, task) => async () => {
    setBusy(label);
    setError?.("");
    try {
      await task();
    } catch (e) {
      setError?.(String(e.message ?? e));
    } finally {
      setBusy("");
      recovery.refresh();
    }
  };
  return {
    onReleaseHold: run("release", () =>
      client.call("recovery.releaseHold", { pubkey, all: true }),
    ),
    onCancelResumes: run("cancel", () =>
      client.call("recovery.cancel", { pubkey, all: true }),
    ),
    onRefresh: () => recovery.refresh(),
  };
}
