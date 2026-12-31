import type {
  ProbeDto,
  RelayStaffBackend,
  StaffContext,
  StaffFailure,
  StaffOutcome,
  StaffRole,
} from "../../features/relay-staff/contract";
import { unsupported } from "../../features/relay-staff/contract";
import type { RoleAnswer } from "./role";
import { createWrites, type Writes } from "./writes";

/** The selected community relay and the identity that would sign for it. */
export type StaffTarget = { relay: string; signer: string };

export type Access =
  | { state: "probing" }
  /** A null role: the relay's admin auth is disabled, so the console is read-only. */
  | { state: "authorized"; role: StaffRole | null }
  | { state: "denied" }
  | { state: "notAdminApi" }
  | { state: "unreachable"; failure: StaffFailure };

type Discovery = {
  relay: string;
  origin: string | null | "pending" | "error";
};

/**
 * Discovery and authorization for the selected relay. While Settings is open,
 * each switch to a signing context checks it, so only staff see the entries
 * and a revoked role doesn't come back; opening Settings again re-checks.
 * Access is remembered per signer, admin host and relay, so one relay's word
 * never counts for another on the same host.
 */
export function createStaff(
  backend: RelayStaffBackend,
  target: () => StaffTarget | null,
  /** The community relay's word on the signer; see `readStaffRole`. */
  readRole: (target: StaffTarget) => Promise<RoleAnswer> = async () =>
    "unknown",
) {
  const listeners = new Set<() => void>();
  const access = new Map<string, Access>();
  const writes = new Map<string, Writes>();
  let discovery: Discovery | null = null;
  let retained = 0;
  let disposed = false;
  /** The context checked last since Settings opened. */
  let checked: string | null = null;
  /** Latest check per context; an older one's result is dropped. */
  const attempts = new Map<string, number>();
  const probing = new Set<string>();
  const emit = () => {
    for (const listener of listeners) listener();
  };

  /** Latest discovery; an older one's answer is dropped. */
  let discovering = 0;
  /**
   * True while the latest discovery is out. Every automatic check waits for
   * it, so none is signed for a host the fresh answer may no longer name.
   */
  let looking = false;
  /**
   * Reads the relay's advertised admin host. `force` re-reads a relay already
   * known, keeping its current host on screen until the new answer lands, so
   * a changed or newly enabled admin API shows without a restart.
   */
  const discover = (force = false) => {
    if (disposed) return;
    const relay = target()?.relay ?? null;
    if (!backend.available || !relay) {
      discovering++;
      looking = false;
      if (discovery) {
        discovery = null;
        emit();
      }
      return;
    }
    const known = discovery?.relay === relay && discovery.origin !== "error";
    if (known && (!force || discovery?.origin === "pending")) return;
    const attempt = ++discovering;
    looking = true;
    if (known) emit();
    if (!known) {
      discovery = { relay, origin: "pending" };
      emit();
    }
    backend.discover(relay).then(
      (origin) => settle(attempt, relay, origin),
      () => settle(attempt, relay, "error"),
    );
  };
  const settle = (
    attempt: number,
    relay: string,
    origin: Discovery["origin"],
  ) => {
    if (disposed || attempt !== discovering) return;
    looking = false;
    if (discovery?.relay !== relay) return;
    if (discovery.origin !== origin) {
      discovery = { relay, origin };
    }
    check();
    emit();
  };

  /** The signing context for the selected relay, once discovery has an origin. */
  const context = (): StaffContext | null => {
    const now = target();
    const origin = discovery?.origin;
    if (!now || discovery?.relay !== now.relay || !origin) return null;
    if (origin === "pending" || origin === "error") return null;
    return { relay: now.relay, origin, signer: now.signer };
  };
  const key = ({ signer, origin, relay }: StaffContext) =>
    `${signer} ${origin} ${relay}`;
  const contextKey = () => {
    const now = context();
    return now && key(now);
  };

  /** The Settings check: one per switch to a context while Settings stays open. */
  const check = () => {
    const now = context();
    const id = contextKey();
    // A community without an admin host counts as a switch too.
    if (!id) checked = null;
    if (disposed || looking || !retained || !now || !id || checked === id)
      return;
    checked = id;
    void probe(now, true);
  };

  /** Settings visibility: shown only to staff of the advertised admin host. */
  const visible = (): boolean | "pending" | "error" => {
    const origin = discovery?.origin;
    if (!origin || origin === "pending") return origin ? "pending" : false;
    if (origin === "error") return "error";
    const now = context();
    const known = now && access.get(key(now));
    if (!known || known.state === "probing") return "pending";
    if (known.state === "authorized") return true;
    return known.state === "unreachable" ? "error" : false;
  };

  /**
   * Checks the signer's role. Reuses a remembered result unless `force`; a
   * forced check keeps the current result on screen until the new one lands.
   */
  const probe = async (context: StaffContext, force = false) => {
    if (disposed) return;
    const id = key(context);
    if (!force && access.has(id)) return;
    if (access.get(id)?.state !== "authorized")
      access.set(id, { state: "probing" });
    probing.add(id);
    const attempt = (attempts.get(id) ?? 0) + 1;
    attempts.set(id, attempt);
    const latest = () => !disposed && attempts.get(id) === attempt;
    emit();
    const next = await ask(
      backend,
      readRole,
      context,
      () => latest() && contextKey() === key(context),
    );
    if (!latest()) return;
    probing.delete(id);
    if (next) {
      // An unchanged role keeps the same session, so its reads do not rerun.
      if (!sameAccess(access.get(id), next)) access.set(id, next);
    } else {
      // Left unfinished, so it may run again. A finished result stays until then.
      if (access.get(id)?.state === "probing") access.delete(id);
      check();
    }
    emit();
  };

  return {
    backend,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    visible,
    /** Enable requires a completed, current check, even while navigation retains its last result. */
    availability():
      | "allowed"
      | "checking"
      | "denied"
      | "error"
      | "unavailable" {
      if (!backend.available) return "unavailable";
      if (looking || !discovery || discovery.origin === "pending")
        return "checking";
      if (discovery.origin === "error") return "error";
      if (!discovery.origin) return "unavailable";
      const now = context();
      const known = now && access.get(key(now));
      if (!known || (now && probing.has(key(now))) || known.state === "probing")
        return "checking";
      if (known.state === "authorized") return "allowed";
      if (known.state === "unreachable") return "error";
      return known.state === "denied" ? "denied" : "unavailable";
    },
    retry() {
      checked = null;
      discover(true);
    },
    dispose() {
      disposed = true;
      discovering++;
      listeners.clear();
    },
    /** The Staff entry: operators only. */
    operatorVisible(): boolean | "pending" | "error" {
      const shown = visible();
      if (shown !== true) return shown;
      const now = context();
      const known = now && access.get(key(now));
      return known?.state === "authorized" && known.role === "operator";
    },
    ensure() {
      // Opening Settings re-reads the admin host and re-checks the
      // context, so a changed admin API or a demotion shows.
      const opening = retained++ === 0;
      if (opening) checked = null;
      discover(opening);
      // While a re-read is out, its answer runs the check, for the host it names.
      check();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        retained--;
      };
    },
    /** Re-run discovery and the check when the relay or identity changes. */
    refresh() {
      if (retained) discover();
      // An identity switch on the same relay changes the context, not discovery.
      check();
      emit();
    },
    context,
    /** Snapshot that changes whenever the signer, admin host or relay does. */
    contextKey,
    /**
     * Writes for exactly this signer, admin host and relay. Kept in memory
     * for the app session, outside every view and authorization state, so a
     * held write is resent unchanged and never under another identity or host.
     */
    writes(context: StaffContext) {
      const id = key(context);
      let held = writes.get(id);
      if (!held) {
        held = createWrites();
        writes.set(id, held);
      }
      return held;
    },
    access(context: StaffContext) {
      return access.get(key(context)) ?? null;
    },
    probe,
    /**
     * Automatic re-check (a 401 or 403, or a change to your own staff entry). Skipped once Settings has closed
     * or another identity, admin host or relay is selected.
     */
    reprobe(context: StaffContext) {
      if (looking || !retained || contextKey() !== key(context)) return;
      void probe(context, true);
    },
  };
}
export type Staff = ReturnType<typeof createStaff>;

/**
 * The community relay names the role, and the admin host must answer too, so
 * people who can't reach it see no entries. Someone who may not read there
 * sends it nothing. Null, with nothing sent, once the check is out of date.
 */
async function ask(
  backend: RelayStaffBackend,
  readRole: (target: StaffTarget) => Promise<RoleAnswer>,
  context: StaffContext,
  current: () => boolean,
): Promise<Access | null> {
  const answer = await readRole(context);
  if (answer === "notStaff") return { state: "denied" };
  if (!current()) return null;
  // Relays without NIP-SR.
  if (answer === "unknown")
    return toAccess(
      await backend.request(context, { route: "probe" }),
      probedAnswer,
    );
  return toAccess(
    await backend.request(context, {
      route: "listReports",
      query: { limit: 1 },
    }),
    () => answer,
  );
}

const probedAnswer = ({ authMode, role }: ProbeDto) =>
  authMode === "disabled" ? "readOnly" : (role ?? "notStaff");

function toAccess<T>(
  outcome: StaffOutcome<T>,
  answerOf: (value: T) => Exclude<RoleAnswer, "unknown">,
): Access {
  if (outcome.ok) {
    const answer = answerOf(outcome.value);
    if (answer === "notStaff") return { state: "denied" };
    return { state: "authorized", role: answer === "readOnly" ? null : answer };
  }
  const failure = outcome.failure;
  // A gateway or SSO page (even on a 401 or 403) is not the relay's answer.
  if (failure.category === "intercepted")
    return { state: "unreachable", failure };
  if (failure.authLost) return { state: "denied" };
  if (unsupported(failure)) return { state: "notAdminApi" };
  return { state: "unreachable", failure };
}

function sameAccess(a: Access | undefined, b: Access) {
  return (
    a?.state === "authorized" && b.state === "authorized" && a.role === b.role
  );
}
