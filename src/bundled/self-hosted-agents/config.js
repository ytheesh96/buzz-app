// Shared constants for the Self-hosted Agents plugin.

/** The built-in runtimes: what a host that doesn't list its own runtimes offers. */
export const RUNTIMES = [
  { id: "claude", title: "Claude Code" },
  { id: "hermes", title: "Hermes" },
  { id: "antigravity", title: "Antigravity" },
];
/** A custom runtime the owner registered on the host (`buzz-host runtimes add`): `custom:<name>`. */
export const isCustomRuntime = (id) =>
  typeof id === "string" && id.startsWith("custom:");
/**
 * The runtimes a machine offers, from its `hello`: built-ins and the owner's
 * custom runtimes (`{id, title, custom: true, icon?}`; guests never get
 * these). An older host lists only built-ins, or nothing: then RUNTIMES.
 */
export function runtimesFrom(serverInfo) {
  const listed = Array.isArray(serverInfo?.runtimes)
    ? serverInfo.runtimes
        .filter(
          (r) =>
            r &&
            typeof r.id === "string" &&
            r.id &&
            r.id !== "codex" &&
            (!isCustomRuntime(r.id) || r.custom === true),
        )
        .map((r) => ({
          id: r.id,
          title:
            typeof r.title === "string" && r.title
              ? r.title
              : (RUNTIMES.find((b) => b.id === r.id)?.title ?? r.id),
          ...(r.custom === true ? { custom: true } : {}),
          ...(r.available === false ? { available: false } : {}),
        }))
    : [];
  return listed.length ? listed : RUNTIMES;
}
/** A runtime's name (a custom one's from the machine's list). An agent saved before hosts dropped Codex can still have it. */
export const runtimeTitle = (id, serverInfo) =>
  (serverInfo ? runtimesFrom(serverInfo) : RUNTIMES).find((r) => r.id === id)
    ?.title ??
  RUNTIMES.find((r) => r.id === id)?.title ??
  (id === "codex"
    ? "Codex"
    : isCustomRuntime(id)
      ? id.slice("custom:".length)
      : id);
export const RUNNERS = [
  { id: "host", title: "Directly on the machine" },
  { id: "docker", title: "Docker sandbox" },
];
export const RESPOND_TO_OPTIONS = [
  { value: "owner-only", label: "Only me" },
  { value: "owner-agents", label: "Me and my agents" },
  { value: "allowlist", label: "Specific people" },
  { value: "anyone", label: "Everyone in this community" },
];
/**
 * RESPOND_TO_OPTIONS for an agent with these saved `people`. Share access (the
 * agent's profile) is where people are picked, so the choice is offered only
 * to an agent that has some, or is set to it.
 */
export const accessOptions = (people = [], respondTo = "") =>
  RESPOND_TO_OPTIONS.filter(
    (o) =>
      o.value !== "allowlist" || people.length > 0 || respondTo === "allowlist",
  ).map((o) =>
    o.value === "allowlist"
      ? {
          ...o,
          label: `${people.length} ${people.length === 1 ? "person" : "people"} you added`,
        }
      : o,
  );
/**
 * The access part of a Settings save: nothing unless it was changed there, so
 * a save of anything else leaves the people Share access holds alone.
 */
export function accessPatch(draft, loaded) {
  const respondTo = draft?.respondTo || "owner-only";
  return respondTo === (loaded?.respondTo || "owner-only")
    ? {}
    : {
        respondTo,
        respondToAllowlist:
          respondTo === "allowlist"
            ? parseAllowlistText(draft.respondToAllowlist)
            : [],
      };
}
const PICK = ["runtime", "model", "effort", "profile"];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/**
 * `now` (just read from the machine) with the edits `draft` makes to
 * `before`. The harness and what is picked for it stay one choice, and edited
 * instructions keep the `base` they started from.
 */
export function rebaseDraft(draft, before, now) {
  const next = { ...now };
  const picked = PICK.some((key) => !same(draft[key], before[key]));
  for (const key of Object.keys(now))
    if (PICK.includes(key) ? picked : !same(draft[key], before[key]))
      next[key] = draft[key];
  if (!same(draft.quotaRecovery, before.quotaRecovery)) {
    const { autoResume, ...backup } = draft.quotaRecovery;
    const { autoResume: savedAuto, ...savedBackup } = before.quotaRecovery;
    next.quotaRecovery = {
      ...now.quotaRecovery,
      ...(autoResume !== savedAuto ? { autoResume } : {}),
      ...(same(backup, savedBackup) ? {} : backup),
    };
  }
  next.base =
    draft.instructions === before.instructions ? now.base : draft.base;
  return next;
}
/** True when people other than the owner can start this agent's turns. */
export const sharedWithPeople = (respondTo) =>
  respondTo === "allowlist" || respondTo === "anyone";
/** Shown wherever a host agent is shared: informational, it blocks nothing. */
export const HOST_SHARED_NOTE =
  "This agent runs directly on its machine: people you share it with can run commands on that machine as you.";
/** For a new agent; an existing one keeps its saved setting. */
export const DEFAULT_CONCURRENCY = 2;
export const CONCURRENCY_VALUES = [1, 2, 4, 6, 8, 12, 16];
export const CONCURRENCY_OPTIONS = CONCURRENCY_VALUES.map((n) => ({
  value: String(n),
  label:
    n === 1
      ? "1 (sequential)"
      : n === DEFAULT_CONCURRENCY
        ? `${n} (default)`
        : `${n} parallel`,
}));
export const EMPTY_RECOVERY = {
  autoResume: true,
  backupRuntime: "",
  backupModel: "",
  backupProfile: "",
};

/** A draft's quota-recovery settings: auto-resume on unless explicitly false; a backup equal to the primary is cleared. */
export function normalizeRecoveryDraft(raw, primaryRuntime = "") {
  const value = raw && typeof raw === "object" ? raw : {};
  let backupRuntime =
    typeof value.backupRuntime === "string" ? value.backupRuntime : "";
  if (backupRuntime && backupRuntime === primaryRuntime) backupRuntime = "";
  return {
    autoResume: value.autoResume !== false,
    backupRuntime,
    backupModel:
      backupRuntime && typeof value.backupModel === "string"
        ? value.backupModel
        : "",
    backupProfile:
      backupRuntime === "hermes" && typeof value.backupProfile === "string"
        ? value.backupProfile
        : "",
  };
}

export const EMPTY = {
  runtime: "claude",
  model: "",
  // The agent's default effort level ("" = the runtime's default).
  effort: "",
  instructions: "",
  profile: "",
  concurrency: DEFAULT_CONCURRENCY,
  runner: "host",
  respondTo: "owner-only",
  respondToAllowlist: [],
  // Quota recovery: auto-resume (on by default) and an optional backup runtime.
  quotaRecovery: EMPTY_RECOVERY,
};

export const AGENT_TYPE_ID = "omarchy";
export const CORE_PLUGIN_ID = "local.buzz-host";

/** Matches self-hosted agents created via Self-hosted Agents (omarchy / local.buzz-host/omarchy). */
export function isSelfHostedAgent(agent) {
  const type = agent?.type;
  return (
    type === AGENT_TYPE_ID ||
    type === `${CORE_PLUGIN_ID}/${AGENT_TYPE_ID}` ||
    (typeof type === "string" && type.endsWith(`/${AGENT_TYPE_ID}`))
  );
}

export function parseAllowlistText(value) {
  const items = Array.isArray(value)
    ? value
    : String(value ?? "").split(/[\s,]+/);
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const clean = String(raw ?? "")
      .trim()
      .toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Parse a Server field input that may be either a plain wss:// URL or a
 * 1-paste guest invite link (`wss://host/_buzz-host#token=bhg_...`).
 */
export function parseInviteInput(raw) {
  const text = String(raw ?? "").trim();
  const hashIndex = text.indexOf("#");
  if (hashIndex < 0) return { url: text, token: undefined };
  const base = text.slice(0, hashIndex).trim();
  const fragment = text.slice(hashIndex + 1);
  const params = new URLSearchParams(fragment);
  const token = params.get("token")?.trim();
  if (!token) return { url: text, token: undefined };
  return { url: base, token };
}

/** Update respondTo in the UI draft; the runner is chosen separately. */
export function applyRespondToChange(draft, respondTo) {
  const next = { ...draft, respondTo };
  if (respondTo !== "allowlist") {
    next.respondToAllowlist = [];
  }
  return next;
}

/** Update runner in the UI draft (host Hermes profiles apply on the host only). */
export function applyRunnerChange(draft, runner) {
  const next = { ...draft, runner };
  if (runner !== "host") next.profile = "";
  // Custom runtimes run only on the host runner: a sandboxed agent goes back to Claude Code.
  if (runner !== "host" && isCustomRuntime(next.runtime)) {
    next.runtime = "claude";
    next.model = "";
    next.effort = "";
  }
  return next;
}

/** Enforce guest-mode constraints on an agent draft (runner, allowed runtimes, concurrency cap). */
export function applyGuestConstraints(draft, serverInfo) {
  if (serverInfo?.role !== "guest") return draft;
  const limits = serverInfo.limits ?? {};
  const allowedRuntimes =
    Array.isArray(limits.allowedRuntimes) && limits.allowedRuntimes.length
      ? limits.allowedRuntimes
      : RUNTIMES.map((r) => r.id);
  const maxConcurrency =
    Number(limits.maxConcurrency) > 0 ? Number(limits.maxConcurrency) : 2;
  const allowHostDesktop = limits.allowHostDesktop === true;
  const next = { ...draft };
  if (allowHostDesktop) {
    next.runner = next.runner === "docker" ? "docker" : "host";
  } else {
    next.runner = "docker";
  }
  next.profile = "";
  if (!allowedRuntimes.includes(next.runtime)) {
    // An older machine's access can still list one it no longer runs (Codex).
    next.runtime =
      allowedRuntimes.find((id) => RUNTIMES.some((r) => r.id === id)) ??
      allowedRuntimes[0];
    next.model = "";
  }
  const currentConc = Number(next.concurrency) || maxConcurrency;
  next.concurrency = Math.min(currentConc, maxConcurrency);
  if (next.quotaRecovery) {
    // A guest's backup must be one of the token's runtimes; never a host Hermes profile.
    const qr = normalizeRecoveryDraft(next.quotaRecovery, next.runtime);
    next.quotaRecovery = allowedRuntimes.includes(qr.backupRuntime)
      ? { ...qr, backupProfile: "" }
      : { ...qr, backupRuntime: "", backupModel: "", backupProfile: "" };
  }
  return next;
}

export const asConfig = (value) => {
  const merged = {
    ...EMPTY,
    ...(value && typeof value === "object" ? value : {}),
  };
  merged.runner = merged.runner || "host";
  merged.respondTo = merged.respondTo || "owner-only";
  merged.respondToAllowlist = parseAllowlistText(merged.respondToAllowlist);
  merged.quotaRecovery = normalizeRecoveryDraft(
    merged.quotaRecovery,
    merged.runtime,
  );
  return merged;
};
