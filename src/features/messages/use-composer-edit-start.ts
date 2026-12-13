import { useEffectEvent } from "react";
import type { useMessageEditScope } from "./MessageEditScope";

import { type useMessageEdit, lastEditableMessage } from "./useMessageEdit";
import { messageEditText } from "./message-edit";
import { MEDIA_TARGET_TAG, type ChannelMessage } from "../relay/contracts";

import {
  MAX_ATTACHMENT_FILES,
  uploadedItem,
  type useAttachmentDraft,
} from "./attachment-draft";

import { splitPartition } from "../relay/partition";
import {
  attachmentMarkdown,
  imetaAttachments,
  validateUploadResult,
} from "../relay/attachments";
import { useEffect } from "react";

import { mentionDraft, type MentionDraft } from "./mention-draft";

import type { useCompletionEditor } from "../conversation/useCompletionEditor";

import { composerMarkdown } from "./composer-markdown";
import type { ComposerInputElement, ComposerLinkEdit } from "./composer-dom";

import { followUpQueue } from "./follow-up-queue";

import { useScheduledEditRequest } from "./ScheduleSend";
import { foldMessages } from "../relay/fold";
import type { ScheduledSend } from "../relay/scheduled-sends";
import type { OwnedComposerProps } from "./MessageComposer.types";
import type { DraftSaveResult } from "./composer-draft-saves";

import type { useComposerDraft } from "./use-composer-draft";

import type { RefObject, Dispatch, SetStateAction } from "react";

/** Starting an edit: of a sent message (Up arrow or a request from the
 * timeline), of a queued follow-up, or of a scheduled send. */
export function useComposerEditStart({
  session,
  channelId,
  threadRootId,
  sourceRootId,
  submission,
  valueRef,
  permitted,
  updateDraft,
  host,
  caret,
  input,
  setLinkEdit,
  flushDraft,
  setError,
  beforeEdit,
  editing,
  setReplacing,
  replacingRef,
  editScope,
  editableRows,
  editDisabled,
  editingDisabled,
  scheduledFiles,
  completion,
}: {
  session: OwnedComposerProps["session"];
  channelId: OwnedComposerProps["channelId"];
  threadRootId: OwnedComposerProps["threadRootId"];
  sourceRootId: OwnedComposerProps["sourceRootId"];
  submission: OwnedComposerProps["submission"];
  valueRef: ReturnType<typeof useComposerDraft>["valueRef"];
  permitted: ReturnType<typeof useComposerDraft>["permitted"];
  updateDraft: ReturnType<typeof useComposerDraft>["updateDraft"];
  host: ReturnType<typeof useComposerDraft>["host"];
  caret: RefObject<number | undefined>;
  input: RefObject<ComposerInputElement | null>;
  setLinkEdit: Dispatch<SetStateAction<ComposerLinkEdit | null>>;
  flushDraft: () => DraftSaveResult | undefined;
  setError: Dispatch<SetStateAction<string | undefined>>;
  beforeEdit: RefObject<{ value: MentionDraft; restore(): void } | undefined>;
  editing: ReturnType<typeof useMessageEdit>;
  setReplacing: Dispatch<
    SetStateAction<
      | {
          id: string;
          at: number;
          parentId?: string;
          mediaTargetUrl?: string;
          chips?: true;
        }
      | undefined
    >
  >;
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
  editScope: ReturnType<typeof useMessageEditScope>;
  editableRows: () => readonly ChannelMessage[];
  editDisabled: boolean;
  editingDisabled: boolean;
  scheduledFiles: ReturnType<typeof useAttachmentDraft>;
  completion: ReturnType<typeof useCompletionEditor>;
}) {
  const startEdit = useEffectEvent((row: ChannelMessage) => {
    if (
      !permitted.current ||
      editingDisabled ||
      editDisabled ||
      submission ||
      !input.current
    )
      return;
    const current = editableRows().find((item) => item.id === row.id);
    if (!current || !lastEditableMessage(session, [current])) {
      setError("This message is no longer available to edit.");
      return;
    }
    if (editing.target || replacingRef.current) {
      setError("Finish or cancel your current edit first.");
      input.current.focus();
      return;
    }
    flushDraft();
    completion.invalidate();
    beforeEdit.current = {
      value: valueRef.current,
      restore: input.current.checkpoint(),
    };
    const next = mentionDraft(
      editing.start(current, (body) => composerMarkdown(mentionDraft(body))),
    );
    valueRef.current = next;
    updateDraft(next);
    input.current.reset(next);
    setLinkEdit(null);
    caret.current = next.text.length;
    setError(undefined);
  });
  const startQueuedEdit = (id: string) => {
    if (
      !host ||
      !permitted.current ||
      editingDisabled ||
      submission ||
      !input.current
    )
      return;
    if (editing.target || replacingRef.current) {
      setError("Finish or cancel your current edit first.");
      input.current.focus();
      return;
    }
    try {
      const queue = followUpQueue(host);
      const entry = queue
        .snapshot()
        .find((entry) => entry.id === id && entry.channelId === channelId);
      if (!entry?.message)
        throw new Error("This queued message is no longer available to edit.");
      const lease = queue.edit(id);
      flushDraft();
      completion.invalidate();
      beforeEdit.current = {
        value: valueRef.current,
        restore: input.current.checkpoint(),
      };
      const body = editing.startDraft({
        id,
        content: entry.text,
        saveDraft: lease.save,
        cancelDraft: lease.cancel,
      });
      const next = mentionDraft(body);
      valueRef.current = next;
      updateDraft(next);
      input.current.reset(next);
      setLinkEdit(null);
      caret.current = next.text.length;
      setError(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const startScheduledEdit = (item: ScheduledSend) => {
    if (
      !item.message ||
      !permitted.current ||
      editingDisabled ||
      submission ||
      !input.current
    )
      return;
    if (editing.target || replacingRef.current) {
      setError("Finish or cancel your current edit first.");
      input.current.focus();
      return;
    }
    flushDraft();
    completion.invalidate();
    beforeEdit.current = {
      value: valueRef.current,
      restore: input.current.checkpoint(),
    };
    const [row] = foldMessages(channelId, "", [item.message], {
      includeReplies: true,
    });
    const text = row
      ? messageEditText(
          row,
          session.profiles.snapshot(),
          session.agentLibrary.snapshot().identities,
        )
      : item.message.content;
    // Its uploads show as chips, as they did before it was scheduled, when
    // the text ends with exactly the links attachmentMessage appended for
    // them; the rest of the text stays as written. Otherwise it is edited
    // as text, links and all.
    // Only uploads this community's relay holds, as a new send checks them.
    const origin = splitPartition(session.scope)?.communityOrigin;
    const uploads = imetaAttachments(item.message.tags);
    const ours =
      !!origin &&
      uploads.length <= MAX_ATTACHMENT_FILES &&
      uploads.length ===
        item.message.tags.filter(([name]) => name === "imeta").length &&
      uploads.every((upload) => {
        try {
          validateUploadResult(upload, origin, upload.size, upload.name);
          return true;
        } catch {
          return false;
        }
      });
    const links = uploads
      .map((upload) => attachmentMarkdown(upload.name, upload))
      .join("\n\n");
    const caption = !(ours && uploads.length)
      ? undefined
      : text === links
        ? ""
        : text.endsWith(`\n\n${links}`)
          ? text.slice(0, -links.length - 2)
          : undefined;
    const next = mentionDraft(caption ?? text);
    const at = item.sendAt ?? Math.floor(Date.now() / 1000);
    const kept = (name: string, marker?: string) =>
      item.message?.tags.find(
        (tag) => tag[0] === name && (marker === undefined || tag[3] === marker),
      )?.[1];
    const parentId = kept("e", "reply");
    const media = kept(MEDIA_TARGET_TAG);
    replacingRef.current = {
      id: item.id,
      at,
      ...(parentId ? { parentId } : {}),
      ...(media ? { mediaTargetUrl: media } : {}),
      ...(caption === undefined ? {} : { chips: true as const }),
    };
    scheduledFiles.store.clear();
    if (caption !== undefined)
      scheduledFiles.store.adopt(uploads.map(uploadedItem));
    setReplacing(replacingRef.current);
    valueRef.current = next;
    updateDraft(next);
    input.current.reset(next);
    setLinkEdit(null);
    caret.current = next.text.length;
    setError(undefined);
    input.current.focus();
  };
  // A scheduled reply is filed under the root its send names.
  useScheduledEditRequest(
    channelId,
    threadRootId ? (sourceRootId ?? threadRootId) : undefined,
    startScheduledEdit,
  );
  useEffect(() => {
    if (!editScope) return;
    const start = (row: ChannelMessage) => startEdit(row);
    editScope.current = start;
    editScope.input.current = input.current;
    return () => {
      if (editScope.current === start) {
        editScope.current = undefined;
        editScope.input.current = null;
      }
    };
  }, [editScope, input]);
  return { startQueuedEdit, startEdit };
}
