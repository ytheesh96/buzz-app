import { useCallback, useSyncExternalStore } from "react";
import {
  draftRecord,
  draftValue,
  type DraftText,
} from "../relay/message-choices";

/** Unsent edits to message drafts, by row key. They live outside the row so
 * they survive the timeline unmounting it (virtualized scrolling, a channel
 * switch) until the pick sends them. */
const edits = new Map<string, DraftText>();
const listeners = new Set<() => void>();
const EMPTY: DraftText = Object.freeze(draftRecord([]));

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The edits to `key`'s draft, by field. */
export function draftEdits(key: string): DraftText {
  return edits.get(key) ?? EMPTY;
}

/** Sets `field` of `key`'s draft to `text`. */
export function editDraft(key: string, field: string, text: string) {
  const current = draftEdits(key);
  if (draftValue(current, field) === text) return;
  const next = draftRecord(
    Object.keys(current).map((name) => [name, draftValue(current, name) ?? ""]),
  );
  next[field] = text;
  edits.set(key, Object.freeze(next));
  emit();
}

/** Forgets `key`'s edits: its pick has sent them. */
export function clearDraftEdits(key: string) {
  if (edits.delete(key)) emit();
}

/** `key`'s edits, kept across remounts. */
export function useDraftEdits(key: string) {
  const values = useSyncExternalStore(
    subscribe,
    () => draftEdits(key),
    () => draftEdits(key),
  );
  const edit = useCallback(
    (field: string, text: string) => editDraft(key, field, text),
    [key],
  );
  return [values, edit] as const;
}
