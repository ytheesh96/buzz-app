import { useGifDraftPreview } from "../../bundled/emoji/GifDraftPreview";

import { useTypingBroadcast } from "./useTypingBroadcast";

import { useComposerDockRef, useComposerScope } from "./composer-overlay";

import { LayerAddressContext } from "./view-layer";

import { useEffectEvent } from "react";

import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { writeClipboardText } from "../../shared/clipboard";

import { composerChips, readComposerSnapshot } from "./composer-document";
import type { useMessageEdit } from "./useMessageEdit";

import { useListedChannel } from "../relay/listed-channel";

import { useFileDrop } from "./use-file-drop";

import {
  ChatCircleIcon,
  LockIcon,
} from "../../shared/design-system/icons/index";
import { channelIcon } from "../channels/channel-icon";

import { useVoiceCapture } from "./useVoiceCapture";

import { useAttachmentDraft } from "./attachment-draft";

import {
  useContext,
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
  useSyncExternalStore,
} from "react";

import { usesLargeEmojiPresentation } from "./emoji-size";

import { useCompletionEditor } from "../conversation/useCompletionEditor";

import type { AnnotationMenuRequest } from "./composer-dom";

import type { ComposerInputElement } from "./composer-dom";

import type { OwnedComposerProps } from "./MessageComposer.types";

import type { useComposerDraft } from "./use-composer-draft";

import type { RefObject, Dispatch, SetStateAction } from "react";

/** The editor's tools and inputs: the edit lock, chips, the typing broadcast,
 * the channel's label and icon, GIF preview, attachments and uploads, voice
 * capture, file drop, the emoji catalog, completion and the annotation menu. */
export function useComposerTools({
  session,
  extensions,
  scope,
  channelId,
  channelName,
  customLabel,
  placeholder,
  onFocusedRemoval,
  threadRootId,
  submission,
  disabled,
  replyHeld,
  permitted,
  value,
  sending,
  admitting,
  active,
  presented,
  draftKey,
  accepted,
  draft,
  solo,
  listed,
  cached,
  host,
  inputId,
  sendHeld,
  input,
  setAttachmentError,
  refuseAttachment,
  editing,
  replacing,
  replacingRef,
}: {
  session: OwnedComposerProps["session"];
  extensions: OwnedComposerProps["extensions"];
  scope: OwnedComposerProps["scope"];
  channelId: OwnedComposerProps["channelId"];
  channelName: OwnedComposerProps["channelName"];
  customLabel: OwnedComposerProps["label"];
  placeholder: OwnedComposerProps["placeholder"];
  onFocusedRemoval: OwnedComposerProps["onFocusedRemoval"];
  threadRootId: OwnedComposerProps["threadRootId"];
  submission: OwnedComposerProps["submission"];
  disabled: ReturnType<typeof useComposerDraft>["disabled"];
  replyHeld: ReturnType<typeof useComposerDraft>["replyHeld"];
  permitted: ReturnType<typeof useComposerDraft>["permitted"];
  value: ReturnType<typeof useComposerDraft>["value"];
  sending: ReturnType<typeof useComposerDraft>["sending"];
  admitting: ReturnType<typeof useComposerDraft>["admitting"];
  active: ReturnType<typeof useComposerDraft>["active"];
  presented: ReturnType<typeof useComposerDraft>["presented"];
  draftKey: ReturnType<typeof useComposerDraft>["draftKey"];
  accepted: ReturnType<typeof useComposerDraft>["accepted"];
  draft: ReturnType<typeof useComposerDraft>["draft"];
  solo: ReturnType<typeof useComposerDraft>["solo"];
  listed: ReturnType<typeof useComposerDraft>["listed"];
  cached: ReturnType<typeof useComposerDraft>["cached"];
  host: ReturnType<typeof useComposerDraft>["host"];
  inputId: ReturnType<typeof useComposerDraft>["inputId"];
  sendHeld: ReturnType<typeof useComposerDraft>["sendHeld"];
  input: RefObject<ComposerInputElement | null>;
  setAttachmentError: Dispatch<
    SetStateAction<Readonly<{ title: string; description: string }> | undefined>
  >;
  refuseAttachment: (description: string) => void;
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
}) {
  const editLocked = useListedChannel(
    listed,
    channelId,
    (channel) => !!channel?.archived || !!channel?.readOnly,
  );
  const editDisabled = disabled || editLocked;
  const chips = useMemo(
    () => composerChips(readComposerSnapshot(value.document)),
    [value.document],
  );
  const editingDisabled =
    disabled ||
    admitting ||
    sending ||
    !!accepted ||
    !!submission?.locked ||
    (editing.target && (editing.locked || editDisabled)) ||
    false;
  const notifyTyping = useTypingBroadcast(
    session.typing?.send,
    channelId,
    threadRootId,
    // A held workspace tells no one it is typing until its target is confirmed.
    active &&
      !replyHeld &&
      !editingDisabled &&
      !editing.target &&
      !submission &&
      !cached,
  );
  // The editor's placeholder is text, so a channel's own placeholder is drawn
  // over it with its sidebar icon; DMs, threads and edits keep their text.
  const ChannelIcon = useListedChannel(listed, channelId, channelIcon);
  const channelLabel =
    !editing.target && customLabel === undefined && !threadRootId;
  const iconPlaceholder =
    channelLabel && placeholder === undefined && ChannelIcon !== ChatCircleIcon;
  const label = channelLabel
    ? `Message ${ChannelIcon === LockIcon ? "" : "#"}${channelName}`
    : editing.target
      ? "Edit message"
      : (customLabel ?? "Reply to thread");
  const gifPreview = useGifDraftPreview(extensions?.tools);
  const attachments = useAttachmentDraft(
    session,
    `${scope}:${draftKey}`,
    channelId,
    !!submission?.attachments,
    host ? [scope, `${draftKey}:files`] : undefined,
  );
  // A scheduled edit's files, kept and added, apart from the draft's staged
  // ones. Each composer has its own: another composer on this draft (media
  // review beside a thread) never touches this one's edit.
  const scheduledFiles = useAttachmentDraft(
    session,
    `${scope}:${draftKey}:scheduled:${inputId}`,
    channelId,
  );
  const composerFiles = replacing ? scheduledFiles : attachments;
  const sentFiles = composerFiles.items;
  // The relay refuses a type only at upload, after the file's chip is shown.
  // Its notice names the files refused while this composer held them, until
  // dismissed. A file that arrives already refused is left to its chip: its
  // draft returned with it, or a failed send restored it under that send's
  // own notice.
  const held = useRef(attachments.items);
  const [refusedTypes, setRefusedTypes] = useState<readonly string[]>([]);
  useEffect(() => {
    const before = held.current;
    held.current = attachments.items;
    const refused = attachments.items.filter(
      (item) =>
        item.unsupported &&
        before.some((prior) => prior.id === item.id && !prior.unsupported),
    );
    if (refused.length)
      setRefusedTypes((ids) => [...ids, ...refused.map((item) => item.id)]);
  }, [attachments.items]);
  const unsupported = attachments.items.filter((item) =>
    refusedTypes.includes(item.id),
  );
  const picker = useRef<HTMLInputElement>(null);
  const pickerFocus = useRef<
    { ids: readonly string[]; owner: Element | null } | undefined
  >(undefined);
  const form = useRef<HTMLFormElement>(null);
  const composerView = useComposerScope();
  // Rows above draw their readers in this dock, around the form.
  const dockRef = useComposerDockRef();
  const layerAddress = useContext(LayerAddressContext);
  const [announcementHost, setAnnouncementHost] = useState<Element | null>(
    null,
  );
  useLayoutEffect(() => {
    const node = form.current;
    if (node)
      setAnnouncementHost(
        node.closest('[role="dialog"][aria-modal="true"]') ??
          node.ownerDocument.body,
      );
  }, []);
  const notify = useToastNotification();
  const handOffFocus = useEffectEvent(() => {
    if (!form.current?.contains(document.activeElement)) return;
    const text = input.current?.value ?? "";
    onFocusedRemoval?.();
    if (!text.trim() || !session.channels?.get?.(channelId)?.archived) return;
    const copy = async () => {
      try {
        await writeClipboardText(text);
        notify("Text copied", "success");
      } catch {
        notify("Couldn’t copy text", "error", {
          label: "Try again",
          onClick: () => void copy(),
          timeout: Infinity,
        });
      }
    };
    notify(`${solo ? "Chat" : "Channel"} archived: ${channelName}`, "info", {
      label: "Copy text",
      onClick: () => void copy(),
      timeout: Infinity,
    });
  });
  useLayoutEffect(() => () => handOffFocus(), []);
  const canAttach = submission
    ? !!submission.attachments && !!session.attachments?.uploadForNewChat
    : !!session.attachments;
  const voice = useVoiceCapture(
    attachments.store,
    !active ||
      editingDisabled ||
      !!editing.target ||
      !!replacing ||
      !canAttach ||
      replyHeld,
    refuseAttachment,
  );
  useEffect(() => {
    if (disabled) attachments.store.cancel();
    else attachments.store.resume();
  }, [disabled, attachments.store]);
  // Queued uploads wait for the release too; they resume where they were.
  // The hold starts in the commit that holds Send, before an upload settles.
  // It ends with the passive effects, after a closing composer's store
  // subscription ends, so only a view that stays open resumes the queue.
  const uploadHold = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    if (replyHeld) uploadHold.current = attachments.store.hold();
  }, [replyHeld, attachments.store]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each hold the layout effect takes ends here.
  useEffect(() => {
    const release = uploadHold.current;
    uploadHold.current = undefined;
    return release;
  }, [replyHeld, attachments.store]);
  useEffect(() => {
    const pending = pickerFocus.current;
    if (!pending) return;
    const selected = pending.ids.map((id) =>
      sentFiles.find((item) => item.id === id),
    );
    if (
      !presented ||
      editingDisabled ||
      editing.target ||
      document.activeElement !== pending.owner ||
      selected.some((item) => !item || item.status === "error")
    ) {
      pickerFocus.current = undefined;
      return;
    }
    if (selected.every((item) => item?.status === "ready")) {
      pickerFocus.current = undefined;
      input.current?.focus();
      return;
    }
    // A later upload must not undo a deliberate focus move, even a round trip.
    const moved = (event: FocusEvent) => {
      if (event.target !== pending.owner) pickerFocus.current = undefined;
    };
    document.addEventListener("focusin", moved, true);
    return () => document.removeEventListener("focusin", moved, true);
  }, [sentFiles, presented, editingDisabled, editing.target, input]);
  const dragging = useFileDrop(
    form,
    active &&
      canAttach &&
      !replyHeld &&
      !editingDisabled &&
      !editing.target &&
      !voice.capturing,
    attachFiles,
  );
  function attachFiles(files: readonly File[], folders?: ReadonlySet<File>) {
    if (
      !permitted.current ||
      editingDisabled ||
      voice.isCapturing() ||
      !files.length
    )
      return;
    if (editing.target) {
      refuseAttachment("Finish editing before attaching new files.");
      return;
    }
    // A release moves only text, so files wait for the confirmed target.
    if (sendHeld.current) {
      refuseAttachment(
        "Attach files after the page confirms where replies go.",
      );
      return;
    }
    if (!canAttach) {
      refuseAttachment(
        submission?.attachments
          ? "Create this conversation before attaching files."
          : submission
            ? "Files can’t be attached here."
            : "Uploads are unavailable on this connection.",
      );
      return;
    }
    // A drop can hold folders, which the notice must not call files.
    const kind = !folders?.size
      ? "file"
      : folders.size === files.length
        ? "folder"
        : "item";
    const store = (replacingRef.current ? scheduledFiles : attachments).store;
    try {
      const before = store.snapshot().length;
      const left = store.add(files, undefined, folders);
      const added = store
        .snapshot()
        .slice(before)
        .map((item) => item.id);
      const refused = files.length - added.length;
      setAttachmentError(
        left.length
          ? {
              title: added.length
                ? `Could not attach ${refused} of ${files.length} ${kind}s`
                : `Could not attach ${refused} ${kind}s`,
              description: left.join(" "),
            }
          : undefined,
      );
      return added;
    } catch (reason) {
      setAttachmentError({
        title: `Could not attach ${kind}`,
        description:
          reason instanceof Error ? reason.message : "Could not attach files.",
      });
    }
  }
  const outbox = session.outbox;
  const emojiCatalog = useSyncExternalStore(
    session.emoji.subscribe,
    session.emoji.snapshot,
    session.emoji.snapshot,
  );
  const largeEmojiDraft = usesLargeEmojiPresentation(
    draft,
    emojiCatalog.entries,
  );
  const completion = useCompletionEditor(
    input,
    active && !editingDisabled && !!outbox?.supports(9),
  );
  const [annotationMenu, setAnnotationMenu] = useState<AnnotationMenuRequest>();
  const closeAnnotationMenu = useCallback(
    () => setAnnotationMenu(undefined),
    [],
  );
  return {
    completion,
    scheduledFiles,
    form,
    outbox,
    editingDisabled,
    editDisabled,
    gifPreview,
    emojiCatalog,
    attachments,
    sentFiles,
    composerView,
    layerAddress,
    notify,
    voice,
    attachFiles,
    pickerFocus,
    canAttach,
    picker,
    dockRef,
    chips,
    notifyTyping,
    ChannelIcon,
    iconPlaceholder,
    label,
    composerFiles,
    setRefusedTypes,
    unsupported,
    announcementHost,
    dragging,
    largeEmojiDraft,
    annotationMenu,
    setAnnotationMenu,
    closeAnnotationMenu,
  };
}
