import type { ComposerSession } from "./composer-session";
import type { MentionDraft } from "./mention-draft";
import type { DraftPicks } from "./ComposerModels";

export type AcceptedDraft = {
  next: MentionDraft;
  revision: string | null | undefined;
  retirementCursor: number | undefined;
  retiredByOwner?: boolean;
};
// Failed post-acceptance cleanup survives composer remounts within this session.
// This is recovery evidence only, not another persistent draft inventory.
const acceptedDrafts = new WeakMap<
  ComposerSession,
  Map<string, AcceptedDraft>
>();
export type RecoveredSend = {
  draft: MentionDraft;
  picks?: DraftPicks;
  preparationError?: unknown;
};
const recoveryListeners = new WeakMap<
  ComposerSession,
  Map<string, Set<(recovered: RecoveredSend) => void>>
>();
// A recovery that no mounted composer consumed replays on remount. Only the
// unpersisted parts need it: the pick snapshot and a preparation failure. The
// saved draft and attachment store remain the owners of the recovered content.
export const missedRecovery = new WeakMap<
  ComposerSession,
  Map<string, RecoveredSend>
>();
export function takeMissedRecovery(session: ComposerSession, key: string) {
  const byKey = missedRecovery.get(session);
  const recovered = byKey?.get(key);
  byKey?.delete(key);
  return recovered;
}
export function notifyRecovered(
  session: ComposerSession,
  key: string,
  recovered: RecoveredSend,
) {
  let byKey = missedRecovery.get(session);
  if (!byKey) {
    byKey = new Map();
    missedRecovery.set(session, byKey);
  }
  byKey.set(key, recovered);
  for (const listener of recoveryListeners.get(session)?.get(key) ?? [])
    listener(recovered);
}
export function errorForRecovery(reason: unknown) {
  return reason instanceof Error
    ? reason.message
    : reason !== undefined
      ? String(reason)
      : undefined;
}
export function subscribeRecovery(
  session: ComposerSession,
  key: string,
  listener: (recovered: RecoveredSend) => void,
) {
  let byKey = recoveryListeners.get(session);
  if (!byKey) {
    byKey = new Map();
    recoveryListeners.set(session, byKey);
  }
  let listeners = byKey.get(key);
  if (!listeners) {
    listeners = new Set();
    byKey.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) byKey.delete(key);
  };
}
export function recoveryFor(session: ComposerSession) {
  let recovery = acceptedDrafts.get(session);
  if (!recovery) {
    recovery = new Map();
    acceptedDrafts.set(session, recovery);
  }
  return recovery;
}
