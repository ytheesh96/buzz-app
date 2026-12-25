import { useCallback, useSyncExternalStore } from "react";
import {
  draftRecord,
  draftValue,
  type DraftText,
} from "../relay/message-choices";
import { clearView, readView, writeView } from "../../shared/view-state";

/** Unsent edits to message drafts, saved as a composer's draft is: per
 * account and community, under the message. They live outside the row so they
 * survive the timeline unmounting it (virtualized scrolling, a channel
 * switch) and a restart, until the pick sends them. */
const edits = new Map<string, DraftText>();
const listeners = new Set<() => void>();
const EMPTY: DraftText = Object.freeze(draftRecord([]));
const memoryKey = (scope: string, id: string) => JSON.stringify([scope, id]);
const viewKey = (id: string) => `message-draft:${id}`;

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The edits to message `id`'s draft, by field. */
export function draftEdits(scope: string, id: string): DraftText {
  const key = memoryKey(scope, id);
  let values = edits.get(key);
  if (!values) {
    const saved = readView<unknown>(scope, viewKey(id), null);
    const fields =
      saved && typeof saved === "object" && !Array.isArray(saved)
        ? Object.entries(saved).filter(([, text]) => typeof text === "string")
        : [];
    values = fields.length ? Object.freeze(draftRecord(fields)) : EMPTY;
    edits.set(key, values);
  }
  return values;
}

/** Sets `field` of message `id`'s draft to `text`. */
export function editDraft(
  scope: string,
  id: string,
  field: string,
  text: string,
) {
  const current = draftEdits(scope, id);
  if (draftValue(current, field) === text) return;
  const next = draftRecord(
    Object.keys(current).map((name) => [name, draftValue(current, name) ?? ""]),
  );
  next[field] = text;
  edits.set(memoryKey(scope, id), Object.freeze(next));
  writeView(scope, viewKey(id), next);
  emit();
}

/** Forgets the edits to message `id`'s draft: its pick has sent them. */
export function clearDraftEdits(scope: string, id: string) {
  if (draftEdits(scope, id) === EMPTY) return;
  edits.set(memoryKey(scope, id), EMPTY);
  try {
    clearView(scope, viewKey(id));
  } catch {
    // The pick shows in their place either way.
  }
  emit();
}

/** The edits to message `id`'s draft, kept across remounts and restarts. */
export function useDraftEdits(scope: string, id: string) {
  const read = () => draftEdits(scope, id);
  const values = useSyncExternalStore(subscribe, read, read);
  const edit = useCallback(
    (field: string, text: string) => editDraft(scope, id, field, text),
    [scope, id],
  );
  return [values, edit] as const;
}
