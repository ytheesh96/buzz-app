export type DraftSaveResult = "saved" | "changed" | "failed";
type FlushDraft = () => DraftSaveResult | undefined;
export const pendingDraftSaves = new Map<string, Set<FlushDraft>>();

export function registerDraftSave(key: string, flush: FlushDraft) {
  let pending = pendingDraftSaves.get(key);
  if (!pending) {
    pending = new Set();
    pendingDraftSaves.set(key, pending);
  }
  pending.add(flush);
  return () => {
    pending.delete(flush);
    if (!pending.size) pendingDraftSaves.delete(key);
  };
}

// Held draft keys whose composer had focus when the hold released.
export const typingThroughRelease = new Set<string>();

/** Operations that retire or replace a saved draft must see pending edits. */
export function flushPendingDraft(scope: string, key: string) {
  for (const flush of pendingDraftSaves.get(`${scope}:${key}`) ?? []) {
    const result = flush();
    if (result === "changed" || result === "failed") return false;
  }
  return true;
}
