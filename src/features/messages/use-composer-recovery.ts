import { traceDraft } from "../../shared/draft-diagnostics";

import { restoreChatLinks } from "./composer-chat-cards";

import { useEffectEvent } from "react";

import { useMessageDeletion } from "./MessageManagement";

import type { useMessageEdit } from "./useMessageEdit";

import type { useOutsideMentions } from "./useOutsideMentions";

import { useEffect, useLayoutEffect, useRef } from "react";

import {
  draftRetirementCursor,
  draftWasRetired,
  viewRevision,
  viewScopePurgeToken,
  subscribeView,
} from "../../shared/view-state";

import { mentionDraft, type MentionDraft } from "./mention-draft";

import type { DraftPicks } from "./ComposerModels";

import type { useCompletionEditor } from "../conversation/useCompletionEditor";

import { composerMarkdown } from "./composer-markdown";
import type { ComposerInputElement, ComposerLinkEdit } from "./composer-dom";

import type { OwnedComposerProps } from "./MessageComposer.types";
import type { DraftSaveResult } from "./composer-draft-saves";

import {
  recoveryFor,
  type AcceptedDraft,
  type RecoveredSend,
  takeMissedRecovery,
  errorForRecovery,
  subscribeRecovery,
  missedRecovery,
} from "./composer-send-recovery";

import type { useComposerDraft } from "./use-composer-draft";

import type { Outbox } from "../relay/outbox";

import type { RefObject, Dispatch, SetStateAction } from "react";

/** Keeping the draft in step with storage: loading and reconciling saved
 * drafts, retired drafts, and finishing or recovering a send that was
 * accepted or recovered while the composer was away. */
export function useComposerRecovery({
  session,
  scope,
  onDraftSaved,
  submission,
  valueRef,
  conflictDraft,
  recoveryKey,
  updateDraft,
  draftKey,
  dirty,
  edited,
  accepted,
  reportConflict,
  revision,
  purgeToken,
  diagnose,
  setStorageFailed,
  writing,
  draftAtRevision,
  savedCursor,
  forgetConflict,
  setConflict,
  diagnosticEditor,
  setAccepted,
  stickyPicks,
  setPicks,
  sendAttempt,
  caret,
  input,
  outside,
  restoreSelection,
  setLinkEdit,
  linkEdit,
  cancelDraftSave,
  persist,
  setError,
  setFailedSend,
  focusRestoredDraft,
  editing,
  replacing,
  replacingRef,
  form,
  outbox,
  completion,
}: {
  session: OwnedComposerProps["session"];
  scope: OwnedComposerProps["scope"];
  onDraftSaved: OwnedComposerProps["onDraftSaved"];
  submission: OwnedComposerProps["submission"];
  valueRef: ReturnType<typeof useComposerDraft>["valueRef"];
  conflictDraft: ReturnType<typeof useComposerDraft>["conflictDraft"];
  recoveryKey: ReturnType<typeof useComposerDraft>["recoveryKey"];
  updateDraft: ReturnType<typeof useComposerDraft>["updateDraft"];
  draftKey: ReturnType<typeof useComposerDraft>["draftKey"];
  dirty: ReturnType<typeof useComposerDraft>["dirty"];
  edited: ReturnType<typeof useComposerDraft>["edited"];
  accepted: ReturnType<typeof useComposerDraft>["accepted"];
  reportConflict: ReturnType<typeof useComposerDraft>["reportConflict"];
  revision: ReturnType<typeof useComposerDraft>["revision"];
  purgeToken: ReturnType<typeof useComposerDraft>["purgeToken"];
  diagnose: ReturnType<typeof useComposerDraft>["diagnose"];
  setStorageFailed: ReturnType<typeof useComposerDraft>["setStorageFailed"];
  writing: ReturnType<typeof useComposerDraft>["writing"];
  draftAtRevision: ReturnType<typeof useComposerDraft>["draftAtRevision"];
  savedCursor: ReturnType<typeof useComposerDraft>["savedCursor"];
  forgetConflict: ReturnType<typeof useComposerDraft>["forgetConflict"];
  setConflict: ReturnType<typeof useComposerDraft>["setConflict"];
  diagnosticEditor: ReturnType<typeof useComposerDraft>["diagnosticEditor"];
  setAccepted: ReturnType<typeof useComposerDraft>["setAccepted"];
  stickyPicks: ReturnType<typeof useComposerDraft>["stickyPicks"];
  setPicks: ReturnType<typeof useComposerDraft>["setPicks"];
  sendAttempt: ReturnType<typeof useComposerDraft>["sendAttempt"];
  caret: RefObject<number | undefined>;
  input: RefObject<ComposerInputElement | null>;
  outside: ReturnType<typeof useOutsideMentions>;
  restoreSelection: RefObject<{ start: number; end: number } | undefined>;
  setLinkEdit: Dispatch<SetStateAction<ComposerLinkEdit | null>>;
  linkEdit: ComposerLinkEdit | null;
  cancelDraftSave: () =>
    | {
        timer: ReturnType<typeof setTimeout>;
        draft: MentionDraft;
        save(): DraftSaveResult;
      }
    | undefined;
  persist: (
    next: MentionDraft,
    expected?: string | null | undefined,
    acceptedDraft?: AcceptedDraft,
  ) => "saved" | "changed" | "failed";
  setError: Dispatch<SetStateAction<string | undefined>>;
  setFailedSend: Dispatch<SetStateAction<string | undefined>>;
  focusRestoredDraft: RefObject<boolean>;
  editing: ReturnType<typeof useMessageEdit>;
  replacing:
    | {
        id: string;
        at: number;
        parentId?: string;
        mediaTargetUrl?: string;
        chips?: true;
      }
    | undefined;
  replacingRef: RefObject<
    | {
        id: string;
        at: number;
        parentId?: string;
        mediaTargetUrl?: string;
        chips?: true;
      }
    | undefined
  >;
  form: RefObject<HTMLFormElement | null>;
  outbox:
    | Outbox
    | Pick<Outbox, "snapshot" | "subscribe" | "supports" | "retry">
    | undefined;
  completion: ReturnType<typeof useCompletionEditor>;
}) {
  function loadSaved(raw: string | null) {
    diagnose("load", revision.current, raw);
    let next: MentionDraft;
    try {
      next = restoreChatLinks(mentionDraft(JSON.parse(raw ?? "null")));
    } catch {
      next = mentionDraft("");
    }
    cancelDraftSave();
    forgetConflict();
    revision.current = raw;
    draftAtRevision.current = next;
    savedCursor.current = draftRetirementCursor(scope, draftKey);
    dirty.current = false;
    edited.current = false;
    valueRef.current = next;
    updateDraft(next);
    input.current?.reset(next);
    // A replaced draft keeps none of the outside-mention switches.
    outside.reset();
    completion.invalidate();
    setLinkEdit(null);
    restoreSelection.current = undefined;
    caret.current = undefined;
    setConflict(false);
    setStorageFailed(false);
  }
  function visibleDraftWasRetired(current: string | null, removed?: string) {
    const backup = conflictDraft.current?.saved;
    const local = valueRef.current;
    const unchangedBackup = backup?.draft === local;
    const raw = unchangedBackup
      ? backup.revision
      : draftAtRevision.current === local
        ? revision.current
        : undefined;
    const cursor = unchangedBackup ? backup.cursor : savedCursor.current;
    return (
      raw != null &&
      current !== raw &&
      (raw === removed || draftWasRetired(scope, draftKey, raw, cursor))
    );
  }
  // Message-local picks return with their recovered draft. Solo preferences
  // remain the chat's current choices, including edits made during an upload.
  const reconcileDraft = useEffectEvent(
    (
      restored?: MentionDraft,
      recoveredPicks?: DraftPicks,
      deletedRevision?: string,
      // The draft was hidden until now, behind a message edit.
      hidden = false,
    ) => {
      traceDraft(scope, draftKey, "reconcile", diagnosticEditor);
      if (
        submission ||
        editing.target ||
        replacingRef.current ||
        writing.current
      )
        return;
      const currentPurgeToken = viewScopePurgeToken(scope);
      if (currentPurgeToken !== undefined && currentPurgeToken !== purgeToken) {
        setAccepted(undefined);
        loadSaved(null);
        return;
      }
      if (accepted) {
        // The recovered revision can precede attachment adoption. The explicit
        // recovery notification below reconciles the mounted owner afterward.
        if (recoveryFor(session).get(recoveryKey) === accepted) return;
        const current = viewRevision(scope, draftKey);
        if (current !== undefined) {
          setAccepted(undefined);
          loadSaved(current);
          if (!stickyPicks && restored && current === JSON.stringify(restored))
            setPicks(recoveredPicks ?? {});
        }
        return;
      }
      const current = viewRevision(scope, draftKey);
      if (current === undefined) return;
      if (visibleDraftWasRetired(current, deletedRevision)) {
        loadSaved(current);
        return;
      }
      diagnose("reconcile", revision.current, current);
      const recovering = !!restored && current === JSON.stringify(restored);
      if (current === revision.current) {
        // The storage listener usually loads the recovered revision before
        // its notification arrives.
        if (!stickyPicks && recovering && !dirty.current)
          setPicks(recoveredPicks ?? {});
        return;
      }
      const empty =
        !valueRef.current.text.trim() &&
        !valueRef.current.recipients.length &&
        !composerMarkdown(valueRef.current).trim();
      // An explicit successful recovery may replace only the cleared follow-up,
      // never a meaningful unsaved edit. Ordinary external revisions keep their
      // conflict behavior. The storage notification may have just backed up
      // that empty follow-up before the explicit recovery reaches this editor.
      if (recovering && empty && !sendAttempt.current) loadSaved(current);
      else if (
        dirty.current ||
        sendAttempt.current ||
        // Loading closes an open link dialog and discards what it holds.
        linkEdit ||
        // Text typed here is never replaced under the user: storage can lose
        // a save that read back, and another window can write mid-typing. The
        // user is here while focus is in this composer, its controls included.
        // A composer holding nothing has nothing to offer back.
        (edited.current &&
          !(empty && !valueRef.current.forward) &&
          !hidden &&
          form.current?.contains(document.activeElement) &&
          document.hasFocus())
      ) {
        const pending = cancelDraftSave();
        // Two windows can independently arrive at the same draft before saving.
        if (pending && current === JSON.stringify(pending.draft)) {
          revision.current = current;
          draftAtRevision.current = pending.draft;
          savedCursor.current = draftRetirementCursor(scope, draftKey);
          setStorageFailed(false);
        } else {
          diagnose("changed", revision.current, current);
          reportConflict();
        }
        return;
      } else loadSaved(current);
      if (!stickyPicks && recovering) setPicks(recoveredPicks ?? {});
    },
  );
  const editingDraft = !!editing.target || !!replacing;
  const deferredRecovery = useRef<RecoveredSend | undefined>(undefined);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (submission) return;
    const stop = subscribeView(
      scope,
      (_key, removed) =>
        reconcileDraft(
          undefined,
          undefined,
          removed?.find(({ key }) => key === draftKey)?.revision,
        ),
      draftKey,
    );
    // Reconcile changes while message-edit mode or mounting paused this listener.
    // The draft restored on leaving an edit was hidden throughout it, so a
    // fully saved one follows wherever focus lands afterwards.
    reconcileDraft(
      deferredRecovery.current?.draft,
      deferredRecovery.current?.picks,
      undefined,
      wasEditing.current && !editingDraft,
    );
    wasEditing.current = editingDraft;
    if (!editingDraft && deferredRecovery.current) {
      takeMissedRecovery(session, recoveryKey);
      const failure = errorForRecovery(
        deferredRecovery.current.preparationError,
      );
      setError(failure);
      setFailedSend(failure);
      deferredRecovery.current = undefined;
    }
    return stop;
  }, [
    scope,
    submission,
    editingDraft,
    session,
    recoveryKey,
    draftKey,
    setError,
    setFailedSend,
  ]);
  const receiveRecovery = useEffectEvent((recovered: RecoveredSend) => {
    const hidden = editing.target || replacingRef.current;
    if (hidden) deferredRecovery.current = recovered;
    reconcileDraft(recovered.draft, recovered.picks);
    if (!hidden) {
      takeMissedRecovery(session, recoveryKey);
      const failure = errorForRecovery(recovered.preparationError);
      setError(failure);
      setFailedSend(failure);
    }
  });
  useEffect(() => {
    const stop = subscribeRecovery(session, recoveryKey, (recovered) =>
      receiveRecovery(recovered),
    );
    // Recovery may have completed between unmount and this subscription. Replay
    // only if its saved caption still owns the draft; never attach an old error
    // to a replacement written while the composer was away.
    const missed = missedRecovery.get(session)?.get(recoveryKey);
    if (missed) {
      if (viewRevision(scope, draftKey) === JSON.stringify(missed.draft))
        receiveRecovery(missed);
      else takeMissedRecovery(session, recoveryKey);
    }
    return stop;
  }, [session, recoveryKey, scope, draftKey]);
  function resolveDraft(keep: boolean) {
    cancelDraftSave();
    const current = viewRevision(scope, draftKey);
    diagnose(keep ? "keep" : "use-saved", revision.current, current);
    if (current === undefined) {
      setStorageFailed(true);
      return;
    }
    if (keep && !visibleDraftWasRetired(current)) {
      dirty.current = true;
      persist(valueRef.current, current);
    } else loadSaved(current);
  }
  function finishDraft(pending: AcceptedDraft) {
    if (recoveryFor(session).get(recoveryKey) !== pending) {
      reconcileDraft();
      return;
    }
    const result = persist(pending.next, pending.revision, pending);
    // No stale sent text needs cleanup if nothing was saved and absence is
    // still readable.
    if (
      result === "failed" &&
      (pending.revision !== null || viewRevision(scope, draftKey) !== null)
    )
      return;
    const peerRevision =
      result === "changed" ? viewRevision(scope, draftKey) : undefined;
    if (result === "changed" && peerRevision === undefined) return;
    recoveryFor(session).delete(recoveryKey);
    setAccepted(undefined);
    // Another editor owns this revision. Acceptance cannot erase its work.
    if (peerRevision !== undefined) {
      loadSaved(peerRevision);
      return;
    }
    dirty.current = false;
    edited.current = false;
    onDraftSaved?.();
  }
  useEffect(() => {
    if (outbox?.supports(9)) void session.emoji.ensure();
  }, [session, outbox]);
  useLayoutEffect(() => {
    // Delivery closes while the input is still disabled. Focus only after React
    // has committed the restored, editable draft; preserve its saved selection.
    if (focusRestoredDraft.current) {
      focusRestoredDraft.current = false;
      input.current?.focus();
    }
    if (restoreSelection.current) {
      const { start, end } = restoreSelection.current;
      input.current?.focus();
      input.current?.setSelectionRange(start, end);
      restoreSelection.current = undefined;
      return;
    }
    if (caret.current === undefined) return;
    input.current?.focus();
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  });
  const requestDeletion = useMessageDeletion();
  return { reconcileDraft, finishDraft, requestDeletion, resolveDraft };
}
