// Orchestrator's calls, and what a handed-out task says about itself. Every
// call carries the agent's pubkey, so the shared client routes it to the
// machine that hosts that agent (pubkey → machine map), never to a remembered
// active machine. The rows on the agent's tabs are in tasks.js.

import { pageVisible } from "../self-hosted-agents/visible.js";

export const ORCH_LIVE_STATUSES = new Set(["queued", "starting", "running"]);

/** How often the list re-reads tasks while one of them is live. */
export const POLL_LIVE_MS = 4000;
const STEP_MAX_CHARS = 100;
const RESULT_MAX_CHARS = 140;

/**
 * The Orchestrator RPCs for one agent. Each call carries the agent's pubkey, so
 * the shared client routes it to the machine hosting that agent.
 */
export function orchestratorCalls(client, pubkey) {
  const tasks = (signal) =>
    client.call("orchestrator.tasks", { pubkey }, { signal, timeoutMs: 30000 });
  const set = (enabled) =>
    client.call("orchestrator.set", { pubkey, enabled }, { timeoutMs: 90000 });
  const cancel = (taskId) =>
    client.call(
      "orchestrator.cancel",
      { pubkey, taskId },
      { timeoutMs: 20000 },
    );
  const retry = (taskId) =>
    client.call("orchestrator.retry", { pubkey, taskId }, { timeoutMs: 90000 });
  const stopAll = (list) =>
    Promise.all(
      (list ?? [])
        .filter((t) => ORCH_LIVE_STATUSES.has(t.status))
        .map((t) => cancel(t.taskId)),
    );
  return { tasks, set, cancel, retry, stopAll };
}

/** "8s", "4m 05s", "1h 02m". */
export function formatElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** How long a task has run: from start (or queueing) until it ended, or until `now`. */
export function taskElapsed(task, now = Date.now()) {
  const start = Number(task?.startedAt) || Number(task?.createdAt) || 0;
  if (!start) return Number(task?.elapsedMs) || 0;
  const end = Number(task.endedAt) || now;
  return Math.max(0, end - start);
}

const STATUS_TEXT = {
  queued: "Queued",
  starting: "Starting",
  running: "Running",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  timed_out: "Timed out",
  interrupted: "Interrupted",
};
export function statusText(status) {
  return (
    STATUS_TEXT[status] ??
    (status ? status[0].toUpperCase() + status.slice(1) : "Unknown")
  );
}

function clip(text, max) {
  const clean = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** "under 1 min", "24 min", "1 hr 5 min": a running time at a glance. */
export function roughTime(ms) {
  const mins = Math.floor((Number(ms) || 0) / 60_000);
  if (mins < 1) return "under 1 min";
  if (mins < 60) return `${mins} min`;
  const rest = mins % 60;
  return `${Math.floor(mins / 60)} hr${rest ? ` ${rest} min` : ""}`;
}

/** "just now", "4 min ago", "2 hr ago", "Dec 3". */
export function ago(at, now = Date.now()) {
  if (!at) return "";
  const secs = Math.max(0, Math.round((now - at) / 1000));
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)} hr ago`;
  return new Date(at).toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
}

export const isLive = (task) => ORCH_LIVE_STATUSES.has(task.status);

/** How a finished task ended: "done", "stopped", or "failed" for anything the
 * owner may want to look at (an error, a time limit, a restart). */
export function outcomeOf(task) {
  if (task.status === "completed") return "done";
  return task.status === "cancelled" ? "stopped" : "failed";
}

/** The line under a task's title: who runs it, for how long and its latest
 * step; or what it came to. */
export function taskLine(task, now = Date.now()) {
  const worker = task.workerName || "";
  if (task.status === "queued") return "Waiting to start";
  if (isLive(task))
    return [
      worker,
      task.status === "running" && roughTime(taskElapsed(task, now)),
      clip(task.latestStep?.title, STEP_MAX_CHARS) ||
        (task.status === "running" ? "Working" : "Starting"),
    ]
      .filter(Boolean)
      .join(" · ");
  if (outcomeOf(task) !== "done")
    return (
      clip(task.error, RESULT_MAX_CHARS) ||
      (task.status === "cancelled" ? "Stopped" : statusText(task.status))
    );
  const first = String(task.result?.text ?? "")
    .split("\n")
    .find((line) => line.trim());
  return clip(first, RESULT_MAX_CHARS) || "Done";
}

/** "Finished · 3 done, 1 failed, 1 stopped", as its parts. */
export function finishedCounts(tasks) {
  const count = (outcome) =>
    tasks.filter((task) => outcomeOf(task) === outcome).length;
  return ["done", "failed", "stopped"]
    .map((outcome) => ({ outcome, text: `${count(outcome)} ${outcome}` }))
    .filter(({ text }) => !text.startsWith("0 "));
}

/** The worker's Solo-chat channel: workerChannelId, else the channel in its buzz:// link. */
export function workerChannelOf(task) {
  if (typeof task?.workerChannelId === "string" && task.workerChannelId)
    return task.workerChannelId;
  if (typeof task?.link !== "string" || !task.link) return "";
  try {
    return new URL(task.link).searchParams.get("channel") || "";
  } catch {
    return "";
  }
}

/**
 * The app navigation target for a worker's Solo chat, in the viewer's current
 * community (`relaySnapshot` is the relay service's snapshot), or null.
 */
export function workerChatTarget(task, relaySnapshot) {
  return chatTarget(workerChannelOf(task), relaySnapshot);
}

/** The app navigation target for a chat by channel id, in the viewer's current community, or null. */
export function chatTarget(channelId, relaySnapshot) {
  const viewer = String(relaySnapshot?.viewer ?? "").toLowerCase();
  const origin = relaySnapshot?.origin;
  if (
    !channelId ||
    relaySnapshot?.status !== "ready" ||
    !/^[0-9a-f]{64}$/.test(viewer) ||
    typeof origin !== "string" ||
    !origin
  )
    return null;
  return {
    version: 1,
    kind: "conversation",
    scope: { viewer, communityOrigin: origin },
    channelId,
  };
}

/**
 * Re-reads an agent's tasks: on refresh(), then every `intervalMs` while any
 * task is live and the page is visible, and once more right after a live task
 * finishes (to pick up its final result). Nothing runs while no task is live;
 * a newer read aborts the one in flight; stop() aborts and cancels everything.
 */
export function createTaskPoller({
  load,
  onData,
  onError,
  intervalMs = POLL_LIVE_MS,
  isVisible = pageVisible,
  // True while buzz-host pushes task changes: refresh() comes from those, not a timer.
  isPushed = () => false,
  timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  },
}) {
  let stopped = false;
  let timer = null;
  let controller = null;
  let live = new Set();

  const clear = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const schedule = () => {
    clear();
    if (stopped || live.size === 0 || !isVisible() || isPushed()) return;
    timer = timers.setTimeout(() => {
      timer = null;
      void refresh();
    }, intervalMs);
  };

  async function refresh() {
    if (stopped) return;
    clear();
    controller?.abort();
    const mine = new AbortController();
    controller = mine;
    let finished = false;
    try {
      const info = await load(mine.signal);
      if (stopped || mine.signal.aborted) return;
      const next = new Set(
        (info?.tasks ?? [])
          .filter((t) => t && ORCH_LIVE_STATUSES.has(t.status))
          .map((t) => t.taskId),
      );
      finished = [...live].some((id) => !next.has(id));
      live = next;
      onData(info);
    } catch (e) {
      if (stopped || mine.signal.aborted) return;
      onError(e);
    } finally {
      if (controller === mine) controller = null;
    }
    if (finished) return refresh();
    schedule();
  }

  return {
    refresh,
    /** Call on `visibilitychange`: pauses while hidden, catches up when shown. */
    visibilityChanged() {
      if (stopped) return;
      if (!isVisible()) clear();
      else if (live.size > 0 && timer === null && controller === null)
        void refresh();
    },
    stop() {
      stopped = true;
      clear();
      controller?.abort();
      controller = null;
    },
    get polling() {
      return timer !== null;
    },
    get liveCount() {
      return live.size;
    },
  };
}
