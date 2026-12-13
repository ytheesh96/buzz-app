import { createPortal } from "react-dom";

import { pastedForward } from "./forward-clipboard";

import { ComposerForward, type useComposerForward } from "./ComposerForward";

import type { useChatLinkSharing } from "./useChatLinkSharing";
import { draftGif } from "../../bundled/emoji/GifDraftPreview";
import { accentButtonStyle } from "../../shared/theme/accent";

import { pastedFiles, pasteLostImage } from "./composer-clipboard";
import { pastedMentionResolver } from "./pasted-mentions";

import type { useConversationPresentation } from "../conversation/ConversationPresentation";

import type { useTypingBroadcast } from "./useTypingBroadcast";

import type { useComposerDockRef, useComposerScope } from "./composer-overlay";

import type { useMessageEditScope } from "./MessageEditScope";
import { selectNewestMessage } from "./message-selection";
import type { useMessageDeletion } from "./MessageManagement";
import {
  ToastNotice,
  type useToastNotification,
} from "../../shared/design-system/ui/Toast";
import { readClipboardImage } from "../../shared/clipboard";
import {
  AddressedAgentsContext,
  SelectedMentionContext,
} from "./selected-mention-context";

import { pastedMentionRecipient } from "./mention-admission";

import { type useMessageEdit, lastEditableMessage } from "./useMessageEdit";

import type { ChannelMessage } from "../relay/contracts";

import { FileDropOverlay } from "./FileDropOverlay";
import type { useFileDrop } from "./use-file-drop";
import { Button } from "../../shared/design-system/ui/Button";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import type { useBringAgents } from "./useBringAgents";
import type { useOutsideMentions } from "./useOutsideMentions";
import { OutsideReferenceNotice } from "./OutsideReferenceNotice";
import { ComposerRecoveryNotice } from "./ComposerRecoveryNotice";
import type { useOldAgentMentions } from "./useOldAgentMentions";

import type { latestOwnMessage } from "./remembered-mentions";

import type { useSendWithModEnterPreference } from "./send-key-preference";
import type { useEditWithUpArrowPreference } from "./edit-key-preference";
import { matches } from "../shortcuts/bindings";
import { isApplePlatform } from "../shortcuts/format";

import {
  ArrowUpIcon,
  PencilSimpleIcon,
  WarningCircleIcon,
  XIcon,
} from "../../shared/design-system/icons/index";

import { channelIconClass } from "../../shared/inline-reference";
import type { useVoiceCapture } from "./useVoiceCapture";
import { ComposerAttachments } from "./ComposerAttachments";
import { ComposerLinkPreviews } from "./ComposerLinkPreviews";
import { unsupportedTypes, type useAttachmentDraft } from "./attachment-draft";
import type { useBackgroundSendPending } from "./background-upload";
import { BackgroundUploadStatus } from "./BackgroundUploadStatus";

import type { useId, ReactNode } from "react";
import type { fullSession } from "./composer-session";

import type { RelaySession } from "../relay/session";

import styles from "./Messages.module.css";

import type { usesLargeEmojiPresentation } from "./emoji-size";
import {
  hasHumanMentionSelection,
  type MentionDraft,
  type MentionRecipient,
} from "./mention-draft";

import { ComposerTools } from "../conversation/ComposerTools";
import { ComposerLinkDialog } from "./ComposerLinkDialog";
import { ComposerLinkMenu } from "./ComposerLinkMenu";
import { ComposerFormattingTools } from "./ComposerFormattingTools";
import type { useMarkdownAsTypedPreference } from "./markdown-input-preference";

import { ComposerModels, type DraftPicks } from "./ComposerModels";
import type { MentionPicks } from "../relay/messages";

import { ComposerCompletions } from "../conversation/ComposerCompletions";
import { WorkspaceCompletion } from "../conversation/workspace-completion";

import type { useCompletionEditor } from "../conversation/useCompletionEditor";
import { ComposerAnnotators } from "../conversation/ComposerAnnotators";
import { AnnotationMenu } from "./AnnotationMenu";

import { formatMediaTime } from "./media-timecode";
import { RichComposerInput } from "./RichComposerInput";

import type {
  ComposerInputElement,
  ComposerLinkEdit,
  ComposerFormat,
} from "./composer-dom";

import { QueuedFollowUps } from "./QueuedFollowUps";

import {
  ComposerScheduledBar,
  SchedulePopover,
  ScheduleSend,
  sendTimePhrase,
} from "./ScheduleSend";

import type { OwnedComposerProps } from "./MessageComposer.types";
import type { DraftSaveResult } from "./composer-draft-saves";
import { conversationLink, noAgents } from "./composer-helpers";
import type { AcceptedDraft } from "./composer-send-recovery";

import { ComposerDockSlot } from "./ComposerDockSlot";
import { ComposerContext } from "./ComposerContext";
import type { useComposerPicks } from "./use-composer-picks";

import type { useComposerInsertion } from "./use-composer-insertion";
import type { RefObject, Dispatch, SetStateAction } from "react";

import type { Outbox } from "../relay/outbox";
import type { ForwardReference } from "./forward-clipboard";
import type {
  DraftRecipient,
  PendingMention,
  ComposerSnapshot,
} from "./mention-draft";
import type { ComposerToken } from "./composer-token";
import type { DefinedIcon } from "../../shared/design-system/icons/index";
import type { CustomEmoji } from "../relay/emoji";
import type { AnnotationMark } from "./composer-annotations";
import type { ComposerCaptureProps } from "../conversation/contracts";
import type { ComponentType, JSX } from "react";

/** The composer's form: the draft editor and its toolbar, the banners and
 * rails around it, and the dialogs it opens. `Composer` computes every value
 * this reads and calls it as its last step, so it renders in the same pass. */
import type { useComposerSeeding } from "./use-composer-seeding";
export type ComposerViewInputs = {
  session: OwnedComposerProps["session"];
  extensions: OwnedComposerProps["extensions"];
  scope: OwnedComposerProps["scope"];
  channelId: OwnedComposerProps["channelId"];
  channelName: OwnedComposerProps["channelName"];
  placeholder: OwnedComposerProps["placeholder"];
  onOpenLink: OwnedComposerProps["onOpenLink"];
  canOpenLink: OwnedComposerProps["canOpenLink"];
  threadRootId: OwnedComposerProps["threadRootId"];
  sourceRootId: OwnedComposerProps["sourceRootId"];
  replyContext: OwnedComposerProps["replyContext"];
  mediaTimeSeconds: OwnedComposerProps["mediaTimeSeconds"];
  clearMediaTime: OwnedComposerProps["clearMediaTime"];
  hideMediaTimeIndicator: NonNullable<
    OwnedComposerProps["hideMediaTimeIndicator"]
  >;
  submission: OwnedComposerProps["submission"];
  ownSoloConversation: NonNullable<OwnedComposerProps["ownSoloConversation"]>;
  chatPresentation: NonNullable<OwnedComposerProps["chatPresentation"]>;
  trailingTool: OwnedComposerProps["trailingTool"];
  workspace: OwnedComposerProps["workspace"];
  active: ReturnType<typeof useConversationPresentation>;
  disabled: boolean;
  replyHeld: boolean;
  sendHeld: RefObject<boolean>;
  sending: boolean;
  inputId: ReturnType<typeof useId>;
  forwardDisclosureId: ReturnType<typeof useId>;
  draftKey: string;
  admitting: boolean;
  permitted: RefObject<boolean>;
  mentionRoster:
    | readonly Readonly<{
        pubkey: string;
        name: string;
        explicit?: true;
        agent?: true;
      }>[]
    | undefined;
  currentRoster: RefObject<
    | readonly Readonly<{
        pubkey: string;
        name: string;
        explicit?: true;
        agent?: true;
      }>[]
    | undefined
  >;
  startsThread: boolean;
  host: ReturnType<typeof fullSession>;
  agentChoices: boolean;
  sendPending: ReturnType<typeof useBackgroundSendPending>;
  accepted: AcceptedDraft | undefined;
  conflict: boolean;
  storageFailed: boolean;
  seedKey: (source: Pick<ChannelMessage, "id">) => string;
  value: MentionDraft;
  seedApplied: RefObject<string | undefined>;
  automaticTag: RefObject<string | undefined>;
  chatCards: readonly string[] | undefined;
  gifs: readonly string[] | undefined;
  editorDraft: {
    text: string;
    forward?: ForwardReference | null;
    recipients: readonly DraftRecipient[];
    pending?: readonly PendingMention[];
    document?: ComposerSnapshot;
  };
  draft: string;
  forwarded: ReturnType<typeof useComposerForward>;
  recipients: readonly Readonly<{
    pubkey: string;
    name: string;
    explicit?: true;
    agent?: true;
  }>[];
  valueRef: RefObject<MentionDraft>;
  presented: boolean;
  seedSource:
    | OwnedComposerProps["threadSeed"]
    | ReturnType<typeof latestOwnMessage>;
  picksSnapshot: ReturnType<typeof useComposerPicks>["picksSnapshot"];
  stickyPicks: ReturnType<typeof useComposerPicks>["stickyPicks"];
  pickReadFailed: ReturnType<typeof useComposerPicks>["pickReadFailed"];
  pickReadPending: ReturnType<typeof useComposerPicks>["pickReadPending"];
  picks: ReturnType<typeof useComposerPicks>["picks"];
  picksLoaded: ReturnType<typeof useComposerPicks>["picksLoaded"];
  changePicks: ReturnType<typeof useComposerPicks>["changePicks"];
  refreshPicks: ReturnType<typeof useComposerPicks>["refreshPicks"];
  pickStorageFailed: ReturnType<typeof useComposerPicks>["pickStorageFailed"];
  resolvedPicks: RefObject<
    | {
        source: { picks: DraftPicks; revision: string | null | undefined };
        pubkeys: readonly string[];
        value: MentionPicks | null;
        error: string | undefined;
      }
    | undefined
  >;
  sessionPlace: { root?: string; channelId: string };
  input: RefObject<ComposerInputElement | null>;
  hasFocused: RefObject<boolean>;
  linkSharing: ReturnType<typeof useChatLinkSharing>;
  bringing: ReturnType<typeof useBringAgents>;
  outside: ReturnType<typeof useOutsideMentions>;
  oldAgents: ReturnType<typeof useOldAgentMentions>;
  linkEdit: ComposerLinkEdit | null;
  setLinkEdit: Dispatch<SetStateAction<ComposerLinkEdit | null>>;
  markdownAsTyped: ReturnType<typeof useMarkdownAsTypedPreference>["enabled"];
  activeFormats: readonly ComposerFormat[];
  setActiveFormats: Dispatch<SetStateAction<readonly ComposerFormat[]>>;
  sendWithModEnter: ReturnType<typeof useSendWithModEnterPreference>;
  editWithUpArrow: ReturnType<typeof useEditWithUpArrowPreference>;
  flushDraft: () => DraftSaveResult | undefined;
  saveDraft: (
    next: MentionDraft,
    source?: "action" | "editor" | "prefill",
  ) => void;
  persist: (
    next: MentionDraft,
    expected?: string | null | undefined,
    acceptedDraft?: AcceptedDraft,
  ) => "failed" | "saved" | "changed";
  error: string | undefined;
  setError: Dispatch<SetStateAction<string | undefined>>;
  failedSend: string | undefined;
  pasteTooLong: boolean;
  setPasteTooLong: Dispatch<SetStateAction<boolean>>;
  attachmentError: Readonly<{ title: string; description: string }> | undefined;
  setAttachmentError: Dispatch<
    SetStateAction<Readonly<{ title: string; description: string }> | undefined>
  >;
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
  replacingTime: HTMLElement | null;
  setReplacingTime: Dispatch<SetStateAction<HTMLElement | null>>;
  retiming: boolean;
  setRetiming: Dispatch<SetStateAction<boolean>>;
  closeScheduledEdit: () => void;
  editScope: ReturnType<typeof useMessageEditScope>;
  editableRows: () => readonly ChannelMessage[];
  namedOnly: DraftRecipient[];
  outsidePlace: "DM" | "chat" | "channel";
  addressedKeys: readonly string[];
  compacting: boolean;
  audience:
    | {
        recipients:
          | readonly Readonly<{
              pubkey: string;
              name: string;
              explicit?: true;
              agent?: true;
            }>[]
          | { pubkey: string; name: string }[];
        named: boolean;
        only(people: readonly MentionRecipient[]): void;
        toggle({ pubkey, name }: MentionRecipient): void;
      }
    | undefined;
  editDisabled: boolean;
  chips: Readonly<{ token: ComposerToken; start: number; end: number }>[];
  editingDisabled: boolean;
  notifyTyping: ReturnType<typeof useTypingBroadcast>;
  ChannelIcon: DefinedIcon;
  iconPlaceholder: boolean;
  label: string;
  attachments: ReturnType<typeof useAttachmentDraft>;
  composerFiles: ReturnType<typeof useAttachmentDraft>;
  sentFiles: ReturnType<typeof useAttachmentDraft>["items"];
  setRefusedTypes: Dispatch<SetStateAction<readonly string[]>>;
  unsupported: ReturnType<typeof useAttachmentDraft>["items"][number][];
  form: RefObject<HTMLFormElement | null>;
  composerView: ReturnType<typeof useComposerScope>;
  dockRef: ReturnType<typeof useComposerDockRef>;
  announcementHost: Element | null;
  notify: ReturnType<typeof useToastNotification>;
  canAttach: boolean;
  voice: ReturnType<typeof useVoiceCapture>;
  dragging: ReturnType<typeof useFileDrop>;
  attachFiles: (
    files: readonly File[],
    folders?: ReadonlySet<File>,
  ) => string[] | undefined;
  outbox:
    | Outbox
    | Pick<Outbox, "snapshot" | "subscribe" | "supports" | "retry">
    | undefined;
  emojiCatalog: Readonly<{
    status: "idle" | "loading" | "ready" | "error";
    entries: readonly CustomEmoji[];
    mine: readonly CustomEmoji[];
    error?: string | undefined;
    transient?: true | undefined;
  }>;
  largeEmojiDraft: ReturnType<typeof usesLargeEmojiPresentation>;
  completion: ReturnType<typeof useCompletionEditor>;
  annotationMenu:
    | Readonly<{
        revision: number;
        mark: AnnotationMark;
        anchor: Readonly<{ getBoundingClientRect(): DOMRect }>;
      }>
    | undefined;
  setAnnotationMenu: Dispatch<
    SetStateAction<
      | Readonly<{
          revision: number;
          mark: AnnotationMark;
          anchor: Readonly<{ getBoundingClientRect(): DOMRect }>;
        }>
      | undefined
    >
  >;
  closeAnnotationMenu: () => void;
  resolveDraft: (keep: boolean) => void;
  finishDraft: (pending: AcceptedDraft) => void;
  requestDeletion: ReturnType<typeof useMessageDeletion>;
  startEdit: (row: ChannelMessage) => void;
  insert: ReturnType<typeof useComposerInsertion>["insert"];
  replaceCompletion: ReturnType<
    typeof useComposerInsertion
  >["replaceCompletion"];
  pendingMentions: ReturnType<typeof useComposerInsertion>["pendingMentions"];
  viewerEdited: RefObject<string | undefined>;
  seeding: RefObject<boolean>;
  recipientHint: ReturnType<typeof useComposerSeeding>["recipientHint"];
  untagged: boolean;
  send: (human?: boolean, at?: number) => Promise<void>;
  isEmptyForShortcuts: () => boolean;
  retimeable: RelaySession["scheduledSends"] | undefined;
  schedulingSession: RelaySession | undefined;
  settledLinks: string;
  settleLinks: Dispatch<SetStateAction<string>>;
  linked: boolean;
  linksDrawn: boolean;
  setLinksDrawn: Dispatch<SetStateAction<boolean>>;
  railDrawn: boolean;
  attachmentsExiting: boolean;
  setAttachmentsExiting: Dispatch<SetStateAction<boolean>>;
  toolCommands: {
    insertText: ReturnType<typeof useComposerInsertion>["insertToolText"];
    insertMention: ReturnType<typeof useComposerInsertion>["insertMention"];
    insertMentions: ReturnType<typeof useComposerInsertion>["insertMentions"];
    replaceRecipients: ReturnType<
      typeof useComposerInsertion
    >["replaceRecipients"];
    replaceRecipientsIfEmpty: ReturnType<
      typeof useComposerInsertion
    >["replaceRecipientsIfEmpty"];
    insertResource: ReturnType<typeof useComposerInsertion>["insertResource"];
    focus: () => void;
  };
  voiceCommands: {
    capture: (
      component: ComponentType<ComposerCaptureProps>,
    ) => false | (() => void);
  };
  queuedCommands: { onEdit: (id: string) => void };
  selectedRecipients: readonly DraftRecipient[];
  addressedAgents: readonly string[];
  context: JSX.Element;
  renderLeadingTools: (tools: ReactNode) => JSX.Element;
  disclosure: JSX.Element | null;
};

export function renderComposerView(inputs: ComposerViewInputs) {
  const {
    session,
    extensions,
    scope,
    channelId,
    channelName,
    placeholder,
    onOpenLink,
    canOpenLink,
    threadRootId,
    sourceRootId,
    replyContext,
    mediaTimeSeconds,
    clearMediaTime,
    hideMediaTimeIndicator,
    submission,
    ownSoloConversation,
    chatPresentation,
    trailingTool,
    workspace,
    active,
    disabled,
    replyHeld,
    sendHeld,
    sending,
    inputId,
    forwardDisclosureId,
    draftKey,
    admitting,
    permitted,
    mentionRoster,
    currentRoster,
    startsThread,
    host,
    agentChoices,
    sendPending,
    accepted,
    conflict,
    storageFailed,
    seedKey,
    value,
    seedApplied,
    automaticTag,
    chatCards,
    gifs,
    editorDraft,
    draft,
    forwarded,
    recipients,
    valueRef,
    presented,
    seedSource,
    picksSnapshot,
    stickyPicks,
    pickReadFailed,
    pickReadPending,
    picks,
    picksLoaded,
    changePicks,
    refreshPicks,
    pickStorageFailed,
    resolvedPicks,
    sessionPlace,
    input,
    hasFocused,
    linkSharing,
    bringing,
    outside,
    oldAgents,
    linkEdit,
    setLinkEdit,
    markdownAsTyped,
    activeFormats,
    setActiveFormats,
    sendWithModEnter,
    editWithUpArrow,
    flushDraft,
    saveDraft,
    persist,
    error,
    setError,
    failedSend,
    pasteTooLong,
    setPasteTooLong,
    attachmentError,
    setAttachmentError,
    editing,
    replacing,
    setReplacing,
    replacingRef,
    replacingTime,
    setReplacingTime,
    retiming,
    setRetiming,
    closeScheduledEdit,
    editScope,
    editableRows,
    namedOnly,
    outsidePlace,
    addressedKeys,
    compacting,
    audience,
    editDisabled,
    chips,
    editingDisabled,
    notifyTyping,
    ChannelIcon,
    iconPlaceholder,
    label,
    attachments,
    composerFiles,
    sentFiles,
    setRefusedTypes,
    unsupported,
    form,
    composerView,
    dockRef,
    announcementHost,
    notify,
    canAttach,
    voice,
    dragging,
    attachFiles,
    outbox,
    emojiCatalog,
    largeEmojiDraft,
    completion,
    annotationMenu,
    setAnnotationMenu,
    closeAnnotationMenu,
    resolveDraft,
    finishDraft,
    requestDeletion,
    startEdit,
    insert,
    replaceCompletion,
    pendingMentions,
    viewerEdited,
    seeding,
    recipientHint,
    untagged,
    send,
    isEmptyForShortcuts,
    retimeable,
    schedulingSession,
    settledLinks,
    settleLinks,
    linked,
    linksDrawn,
    setLinksDrawn,
    railDrawn,
    attachmentsExiting,
    setAttachmentsExiting,
    toolCommands,
    voiceCommands,
    queuedCommands,
    selectedRecipients,
    addressedAgents,
    context,
    renderLeadingTools,
    disclosure,
  } = inputs;
  return (
    <SelectedMentionContext.Provider value={selectedRecipients}>
      {context}
      {active && bringing.dialog}
      {active && oldAgents.dialog}
      {active && linkSharing.dialog}
      {!submission && !threadRootId && host && (
        <QueuedFollowUps
          session={host}
          channelId={channelId}
          disabled={disabled || !active || replyHeld || !!editing.target}
          onEdit={queuedCommands.onEdit}
          focusComposer={toolCommands.focus}
        />
      )}
      {/* Stay inside a modal host, but outside workspace modal-isolation boundaries. */}
      {announcementHost &&
        createPortal(
          <div
            id={`${inputId}-forward-announcement`}
            aria-live="polite"
            aria-atomic="true"
            className="sr-only"
          >
            {presented ? disclosure : null}
          </div>,
          announcementHost,
        )}
      <ComposerDockSlot dockRef={composerView ? dockRef : undefined}>
        {active && !editing.target && !submission ? outside.strip : null}
        {active && outsidePlace !== "channel" ? (
          <OutsideReferenceNotice people={namedOnly} place={outsidePlace} />
        ) : null}
        {active && <ComposerRecoveryNotice recovery={session.recovery} />}
        {active &&
          !editing.target &&
          !replacing &&
          schedulingSession?.scheduledSends && (
            <ComposerScheduledBar
              scheduled={schedulingSession.scheduledSends}
              session={schedulingSession}
              channelId={channelId}
              {...(threadRootId
                ? { rootId: sourceRootId ?? threadRootId }
                : {})}
              notify={notify}
            />
          )}
        <form
          ref={form}
          className={styles.composer}
          data-composer-surface=""
          data-message-composer=""
          data-thread={!!threadRootId || undefined}
          data-chat-presentation={chatPresentation || undefined}
          data-file-drag={dragging || undefined}
          data-editing={!!editing.target || undefined}
          data-conversation-controls={
            (active && !editing.target && !!trailingTool) || undefined
          }
          data-attachments={
            (!editing.target && (railDrawn || attachmentsExiting)) || undefined
          }
          onKeyDown={(event) => {
            if (
              (editing.target || replacing) &&
              event.key === "Escape" &&
              !event.defaultPrevented &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229 &&
              !completion.composing.current
            ) {
              event.preventDefault();
              event.stopPropagation();
              if (replacing) {
                if (!sending) closeScheduledEdit();
              } else if (!editing.busy) editing.close();
            }
          }}
          onPasteCapture={(event) => {
            const files = pastedFiles(event.clipboardData);
            const lost = pasteLostImage(event.clipboardData, files);
            if (!files.length && !lost) return;
            event.preventDefault();
            event.stopPropagation();
            if (!lost) {
              attachFiles(files);
              return;
            }
            // Without the app's copy, an empty file still says why nothing attached.
            void readClipboardImage()
              .catch(() => null)
              .then((image) => {
                if (image) attachFiles([image]);
                else if (files.length) attachFiles(files);
              });
          }}
          aria-label={
            editing.target
              ? "Edit message"
              : threadRootId
                ? "Reply to thread"
                : `Send a message to ${channelName}`
          }
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <label className="sr-only" htmlFor={inputId}>
            {label}
          </label>
          {active && extensions?.completions && (
            <WorkspaceCompletion.Provider
              value={editing.target ? undefined : workspace}
            >
              <AddressedAgentsContext.Provider
                value={editing.target ? noAgents : addressedAgents}
              >
                <ComposerCompletions
                  registry={extensions.completions}
                  identityMarks={extensions.identityMarks}
                  editor={completion}
                  input={input}
                  session={session}
                  scope={scope}
                  channelId={channelId}
                  threadRootId={threadRootId}
                  inviteAgents={agentChoices && !editing.target}
                  replace={replaceCompletion}
                  resolved={chips.length ? { ...value, tokens: chips } : value}
                />
              </AddressedAgentsContext.Provider>
            </WorkspaceCompletion.Provider>
          )}
          {extensions?.annotators && (
            // Annotators see exactly what completion providers may observe.
            <ComposerAnnotators
              registry={extensions.annotators}
              input={input}
              enabled={active && !editingDisabled && !!outbox?.supports(9)}
              epoch={[
                scope,
                channelId,
                threadRootId ?? "",
                editing.target?.id ?? "",
              ].join("\n")}
              session={session}
              scope={scope}
              channelId={channelId}
              threadRootId={threadRootId}
              inviteAgents={agentChoices && !editing.target}
            />
          )}
          {annotationMenu && (
            <AnnotationMenu
              key={`${annotationMenu.revision}:${annotationMenu.mark.start}`}
              request={annotationMenu}
              input={input}
              onClose={closeAnnotationMenu}
            />
          )}
          <BackgroundUploadStatus
            session={session}
            focusTarget={input}
            here={
              presented ? conversationLink(channelId, threadRootId) : undefined
            }
            onOpenLink={onOpenLink}
          />
          {dragging && <FileDropOverlay composer={form} />}
          {attachmentError && (
            <ToastNotice
              title={attachmentError.title}
              description={attachmentError.description}
              onDismiss={() => setAttachmentError(undefined)}
            />
          )}
          {/* A composer under a covering tab keeps uploading. This notice
            names no conversation, so it waits until its own is shown. */}
          {presented && unsupported.length > 0 && (
            <ToastNotice
              title={
                unsupported.length === 1
                  ? "Could not attach file"
                  : `Could not attach ${unsupported.length} files`
              }
              description={unsupportedTypes(
                unsupported.map((item) => item.file.name),
              )}
              onDismiss={() => setRefusedTypes([])}
            />
          )}
          <ComposerContext key={editing.target || replacing ? "edit" : "reply"}>
            {editing.target ? (
              <div className={styles.replyContext}>
                <PencilSimpleIcon size={18} aria-hidden="true" />
                <div>Editing message</div>
                <IconButton
                  type="button"
                  size="sm"
                  aria-label={editing.locked ? "Close edit" : "Cancel edit"}
                  disabled={editing.busy}
                  onClick={editing.close}
                  icon={<XIcon size={16} aria-hidden="true" />}
                />
              </div>
            ) : replacing ? (
              <div className={styles.replyContext}>
                <PencilSimpleIcon size={18} aria-hidden="true" />
                <div>
                  Editing message scheduled for{" "}
                  <Button
                    ref={setReplacingTime}
                    variant="link"
                    size="inline"
                    aria-label={`Change time, ${sendTimePhrase(replacing.at)}`}
                    disabled={sending || !retimeable?.limits.accepting}
                    onClick={() => setRetiming(true)}
                  >
                    {sendTimePhrase(replacing.at)}
                  </Button>
                </div>
                {retimeable && (
                  <SchedulePopover
                    anchor={replacingTime}
                    open={retiming}
                    onOpenChange={setRetiming}
                    title="Change time"
                    confirmLabel="Save"
                    initial={
                      replacing.at > Date.now() / 1000
                        ? replacing.at
                        : undefined
                    }
                    maxAhead={retimeable.limits.maxAhead}
                    confirm={async (at) => {
                      // The new time saves now; the text saves with Save changes.
                      await retimeable.reschedule(replacing.id, at);
                      if (replacingRef.current?.id === replacing.id)
                        setReplacing({ ...replacingRef.current, at });
                      setRetiming(false);
                      notify(`Scheduled for ${sendTimePhrase(at)}`, "success");
                    }}
                  />
                )}
                <IconButton
                  type="button"
                  size="sm"
                  aria-label="Cancel edit"
                  disabled={sending}
                  onClick={closeScheduledEdit}
                  icon={<XIcon size={16} aria-hidden="true" />}
                />
              </div>
            ) : (
              replyContext
            )}
          </ComposerContext>
          <div className={styles.composerContent}>
            {!editing.target && value.forward && (
              <ComposerForward
                session={host}
                state={forwarded}
                scope={scope}
                disabled={editingDisabled}
                onRemove={() => {
                  saveDraft({ ...valueRef.current, forward: null });
                  setError(undefined);
                  input.current?.focus();
                }}
              />
            )}
            {!editing.target && (
              <ComposerAttachments
                // A scheduled message's files are its conversation's media.
                media={
                  replacing
                    ? (url: string) => session.media(url, undefined, channelId)
                    : session.media
                }
                renderers={extensions?.attachments}
                items={sentFiles}
                gifs={
                  replacing
                    ? undefined
                    : gifs?.map((markdown) => ({
                        markdown,
                        // The alt text names the tile even when its media is unavailable.
                        title:
                          markdown.slice(2, markdown.indexOf("](")) || "GIF",
                        source: draftGif(markdown, session.media)?.source,
                      }))
                }
                removeGif={(markdown) => {
                  saveDraft({
                    ...valueRef.current,
                    gifs:
                      valueRef.current.gifs?.filter(
                        (item) => item !== markdown,
                      ) ?? [],
                  });
                  input.current?.focus();
                }}
                disabled={editingDisabled}
                links={
                  linked && extensions?.linkPreviews ? (
                    <ComposerLinkPreviews
                      settled={settledLinks}
                      settle={settleLinks}
                      current={() => valueRef.current.text}
                      registry={extensions.linkPreviews}
                      settings={extensions.settings}
                      onOpenLink={(url) => onOpenLink?.(url) ?? false}
                      onDrawn={setLinksDrawn}
                      replace={({ start, end, text }) => {
                        const replaced = !!input.current?.insertText(
                          text,
                          undefined,
                          { start, end },
                          undefined,
                          false,
                        );
                        // The removed card took focus with it.
                        if (replaced) input.current?.focus();
                        return replaced;
                      }}
                    />
                  ) : undefined
                }
                linksDrawn={linksDrawn}
                onExitComplete={() => setAttachmentsExiting(false)}
                remove={(id) => {
                  const item = composerFiles.items.find(
                    (candidate) => candidate.id === id,
                  );
                  composerFiles.store.remove(id);
                  if (item?.status === "error" && item.error === error)
                    setError(undefined);
                  input.current?.focus();
                }}
                // An upload waits for the release, as a new file does.
                retry={
                  replyHeld
                    ? undefined
                    : (id) => {
                        if (sendHeld.current) return;
                        const item = composerFiles.items.find(
                          (candidate) => candidate.id === id,
                        );
                        composerFiles.store.retry(id);
                        if (item?.status === "error" && item.error === error)
                          setError(undefined);
                      }
                }
              />
            )}
            <ComposerLinkMenu
              active={presented}
              editor={input}
              className={styles.composerInput}
              panels={extensions?.linkPanels}
              canOpenLink={canOpenLink}
              onOpenLink={
                onOpenLink && threadRootId
                  ? (target) =>
                      onOpenLink(target, {
                        rootId: sourceRootId ?? threadRootId,
                        ...(composerView && {
                          view: { rootId: composerView.rootId },
                        }),
                      })
                  : onOpenLink
              }
            >
              <RichComposerInput
                isEmptyForShortcuts={isEmptyForShortcuts}
                ref={input}
                id={inputId}
                disabled={editingDisabled}
                value={draft}
                draft={editorDraft}
                session={session}
                scope={scope}
                channelId={channelId}
                extensions={extensions}
                emoji={emojiCatalog.entries}
                muted={
                  outsidePlace !== "channel"
                    ? [
                        ...namedOnly.map((person) => person.pubkey),
                        ...(editing.target || submission ? [] : outside.muted),
                      ]
                    : editing.target || submission
                      ? undefined
                      : outside.muted
                }
                mutedPlace={outsidePlace}
                onSemanticPaste={(data) => {
                  const reference = pastedForward(data);
                  if (reference) {
                    if (editing.target || submission) {
                      setError(
                        "Finish this edit before pasting a forwarded message.",
                      );
                      return true;
                    }
                    if (valueRef.current.forward) {
                      setError(
                        "Only one forwarded message can be attached. Remove it before pasting another.",
                      );
                      return true;
                    }
                    const { note, ...source } = reference;
                    if (note && !insert(note)) return true;
                    saveDraft({ ...valueRef.current, forward: source });
                    return true;
                  }
                  return false;
                }}
                onPasteTooLong={() => setPasteTooLong(true)}
                aria-describedby={
                  pasteTooLong ? `${inputId}-paste-error` : undefined
                }
                onDraftChange={(next) => {
                  // Remounting the editor can replay our own prefill as a change.
                  if (
                    automaticTag.current !== undefined &&
                    automaticTag.current === JSON.stringify(next)
                  )
                    return;
                  setPasteTooLong(false);
                  const textChanged = next.text !== valueRef.current.text;
                  // The default tag's prefill shows without being saved.
                  if (seeding.current) {
                    saveDraft(next, "prefill");
                    return;
                  }
                  if (!editing.target) {
                    // The user's edit settles the seed on screen, as settled
                    // evidence does: clearing it lasts until the composer is
                    // shown again, while a newer message of the viewer's, sent
                    // elsewhere, still seeds.
                    if (seedSource) seedApplied.current = seedKey(seedSource);
                    automaticTag.current = undefined;
                    viewerEdited.current = draftKey;
                  }
                  saveDraft(next, "editor");
                  completion.observe(true);
                  if (textChanged && next.text.trim()) notifyTyping();
                }}
                onFormatsChange={setActiveFormats}
                onEditLink={setLinkEdit}
                onAnnotationMenu={
                  extensions?.annotators ? setAnnotationMenu : undefined
                }
                // Pasted identity links notify admitted recipients under their
                // current names; edits never add recipients. Send still asks
                // before adding someone outside the channel.
                acceptRecipient={(pubkey) =>
                  editing.target
                    ? null
                    : pastedMentionRecipient(
                        session,
                        channelId,
                        pubkey,
                        agentChoices,
                        mentionRoster,
                      )
                }
                onPastedMentions={
                  editing.target
                    ? undefined
                    : (chips) => {
                        // Every handle shares one roster read. Pending chips already
                        // provide send-waiting, cancellation, limits and refusal UI.
                        const resolve = pastedMentionResolver(
                          session,
                          channelId,
                          agentChoices,
                          chips.map((chip) => chip.name),
                          () => currentRoster.current,
                        );
                        for (const { id, name } of chips)
                          pendingMentions.current.set(id, {
                            resolve: (signal) => resolve(name, signal),
                            ...(hasHumanMentionSelection()
                              ? { explicit: true as const }
                              : {}),
                          });
                      }
                }
                data-single-emoji={largeEmojiDraft || undefined}
                data-emoji-images-only={
                  (largeEmojiDraft &&
                    /^\s*(?::[a-z0-9_-]{1,64}:\s*)+$/i.test(draft)) ||
                  undefined
                }
                // Choosing this conversation's tab resumes typing here.
                data-tab-focus=""
                maxLength={Math.max(
                  0,
                  (submission?.maxLength ?? 16000) -
                    [...(chatCards ?? []), ...(gifs ?? [])].reduce(
                      (size, card) => size + card.length + 2,
                      0,
                    ),
                )}
                aria-label={label}
                placeholder={placeholder ?? label}
                onFocus={() => {
                  hasFocused.current = true;
                  completion.observe(true);
                }}
                onBlur={() => {
                  flushDraft();
                  completion.invalidate();
                }}
                onSelect={() => {
                  completion.observe();
                }}
                onCompositionStart={() => {
                  completion.composing.current = true;
                  completion.invalidate();
                }}
                onCompositionEnd={() => {
                  completion.composing.current = false;
                  completion.observe(true);
                }}
                onKeyDown={(event) => {
                  if (
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229 ||
                    completion.composing.current
                  )
                    return;
                  if (
                    event.shiftKey &&
                    ["ArrowLeft", "ArrowRight", "Home", "End"].includes(
                      event.key,
                    )
                  ) {
                    completion.invalidate();
                    return;
                  }
                  if (completion.keys.current?.(event)) return;
                  // Enter ends an emoticon as Space does, before it sends or
                  // breaks the line; an open completion list keeps Enter above.
                  if (event.key === "Enter")
                    event.currentTarget.convertEmoticon();
                  if (
                    event.key === "ArrowUp" &&
                    !event.shiftKey &&
                    !event.altKey &&
                    !event.ctrlKey &&
                    !event.repeat &&
                    !event.defaultPrevented &&
                    isEmptyForShortcuts()
                  ) {
                    // The default selects the newest message; the preference
                    // and ⌘↑ edit using the same conversation-scoped lookup.
                    if (
                      !event.metaKey &&
                      !editWithUpArrow &&
                      selectNewestMessage(editScope?.list.current)
                    ) {
                      event.preventDefault();
                      return;
                    }
                    const target = lastEditableMessage(session, editableRows());
                    if (target) {
                      event.preventDefault();
                      startEdit(target);
                    }
                    return;
                  }
                  // ⌘/Ctrl+Enter sends in either mode, even inside a list where
                  // Enter adds an item. With it chosen, plain Enter falls through
                  // to the editor's line break.
                  if (
                    matches(
                      [{ key: "Enter", mod: true }],
                      event.nativeEvent,
                      isApplePlatform(navigator.platform),
                    )
                  ) {
                    event.preventDefault();
                    if (!event.repeat) send(event.nativeEvent.isTrusted);
                    return;
                  }
                  if (
                    !sendWithModEnter &&
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.altKey &&
                    !event.ctrlKey &&
                    !event.metaKey
                  ) {
                    event.preventDefault();
                    // Holding Enter must not send after an empty list item exits.
                    if (event.repeat) return;
                    if (
                      activeFormats.includes("bullet_list") ||
                      activeFormats.includes("ordered_list")
                    ) {
                      event.currentTarget.insertLineBreak();
                      return;
                    }
                    send(event.nativeEvent.isTrusted);
                  }
                }}
              />
              {iconPlaceholder && (
                // Its words are drawn by CSS, like the editor's own placeholder,
                // so find-in-page and copying skip them.
                <span
                  className={styles.channelPlaceholder}
                  aria-hidden="true"
                  data-lead="Message"
                  data-name={channelName}
                >
                  <ChannelIcon className={channelIconClass(ChannelIcon)} />
                </span>
              )}
            </ComposerLinkMenu>
          </div>
          {!editing.target &&
            threadRootId &&
            mediaTimeSeconds !== undefined &&
            !hideMediaTimeIndicator && (
              <div className={styles.mediaComposerAnchor}>
                <span>Commenting at {formatMediaTime(mediaTimeSeconds)}</span>
                <IconButton
                  size="compact"
                  type="button"
                  onClick={clearMediaTime}
                  aria-label="Remove video time"
                  icon={<XIcon size={13} />}
                />
              </div>
            )}
          {disclosure && (
            <div id={forwardDisclosureId} className="text-subtle">
              {disclosure}
            </div>
          )}
          {voice.element}
          <div className={styles.composerActions} hidden={voice.capturing}>
            <div className={styles.composerToolRow}>
              {active && (
                <ComposerFormattingTools
                  formatting={!markdownAsTyped}
                  disabled={editingDisabled}
                  singleRow={chatPresentation || !!trailingTool}
                  // Schedule follows the formatting toggle, then conversation
                  // controls (Berd's project).
                  trailing={
                    !editing.target ? (
                      <>
                        {!replacing && schedulingSession?.scheduledSends && (
                          <ScheduleSend
                            scheduled={schedulingSession.scheduledSends}
                            channelId={channelId}
                            {...(threadRootId
                              ? { rootId: sourceRootId ?? threadRootId }
                              : {})}
                            disabled={
                              disabled ||
                              replyHeld ||
                              (stickyPicks &&
                                (pickReadPending || pickReadFailed)) ||
                              untagged ||
                              compacting ||
                              !!accepted ||
                              conflict ||
                              sendPending ||
                              admitting ||
                              sending ||
                              attachments.blocked ||
                              (!draft.trim() &&
                                !chatCards?.length &&
                                !attachments.items.length &&
                                !gifs?.length)
                            }
                            onSchedule={(at) => void send(true, at)}
                          />
                        )}
                        {trailingTool}
                      </>
                    ) : undefined
                  }
                  activeFormats={activeFormats}
                  toggleFormat={(format) => input.current?.toggleFormat(format)}
                  editLink={() => {
                    const edit = input.current?.editLink();
                    if (edit) setLinkEdit(edit);
                  }}
                >
                  {extensions ? (
                    <ComposerTools
                      registry={extensions.tools}
                      {...(canAttach && !editing.target && !replyHeld
                        ? { capture: voiceCommands.capture }
                        : {})}
                      renderLeading={renderLeadingTools}
                      session={session}
                      scope={scope}
                      channelId={channelId}
                      threadRootId={threadRootId}
                      disabled={editingDisabled}
                      inviteAgents={agentChoices && !editing.target}
                      recipients={recipients}
                      audience={audience}
                      {...toolCommands}
                    />
                  ) : (
                    renderLeadingTools(null)
                  )}
                </ComposerFormattingTools>
              )}
              {active &&
                !editing.target &&
                (!submission || ownSoloConversation) &&
                !!addressedKeys.length && (
                  <ComposerModels
                    profiles={session.profiles}
                    media={session.media}
                    pubkeys={addressedKeys}
                    value={picks}
                    disabled={editingDisabled || pickReadFailed || !picksLoaded}
                    resettable={stickyPicks}
                    explicitOnly={!!submission && stickyPicks}
                    onChange={changePicks}
                    focusAfterPickerRemoval={() => input.current?.focus()}
                    onResolved={(next, error) => {
                      resolvedPicks.current =
                        next === undefined
                          ? undefined
                          : {
                              source: picksSnapshot,
                              pubkeys: addressedKeys,
                              value: next,
                              error,
                            };
                    }}
                    onRetryInventory={() => void session.agentChoices.refresh()}
                    startsThread={startsThread}
                    place={sessionPlace}
                  />
                )}
              {submission?.sendButton !== false && (
                <IconButton
                  variant={
                    draft.trim() ||
                    value.forward ||
                    chatCards?.length ||
                    gifs?.length ||
                    sentFiles.length
                      ? "primary"
                      : "ghost"
                  }
                  size="toolbar"
                  type="submit"
                  onClick={(event) => {
                    if (!event.nativeEvent.isTrusted) return;
                    event.preventDefault();
                    void send(true);
                  }}
                  style={editing.target ? undefined : accentButtonStyle}
                  aria-label={
                    editing.target || replacing
                      ? "Save changes"
                      : "Send message"
                  }
                  aria-describedby={
                    !editing.target && forwarded.disclosure
                      ? forwardDisclosureId
                      : undefined
                  }
                  title={
                    replyHeld
                      ? "Checking where replies go…"
                      : editing.target || replacing
                        ? "Save changes"
                        : compacting
                          ? "Wait for compaction to finish, or interrupt it."
                          : untagged
                            ? recipientHint
                            : "Send message"
                  }
                  focusableWhenDisabled={
                    replyHeld ||
                    untagged ||
                    (!editing.target && compacting) ||
                    undefined
                  }
                  disabled={
                    disabled ||
                    replyHeld ||
                    (!editing.target &&
                      stickyPicks &&
                      (pickReadPending || pickReadFailed)) ||
                    untagged ||
                    (!editing.target && compacting) ||
                    (!editing.target &&
                      (!!accepted || conflict || sendPending)) ||
                    (!!editing.target && (editing.locked || editDisabled)) ||
                    admitting ||
                    sending ||
                    submission?.disabled ||
                    (!editing.target && forwarded.blocked) ||
                    (!editing.target && composerFiles.blocked) ||
                    (!draft.trim() &&
                      !value.forward &&
                      !chatCards?.length &&
                      ((!!submission && !submission.allowAttachmentOnly) ||
                        (!sentFiles.length && !gifs?.length)) &&
                      !(
                        editing.target &&
                        requestDeletion &&
                        session.outbox?.supports(5)
                      ))
                  }
                  icon={<ArrowUpIcon size={16} />}
                />
              )}
            </div>
          </div>
          {!editing.target && compacting && (
            <p className={styles.composerStatus} role="status">
              Compacting session…
            </p>
          )}
          {pasteTooLong && (
            <p
              id={`${inputId}-paste-error`}
              role="alert"
              className="buzz-composer-error flex items-start gap-1"
            >
              <WarningCircleIcon
                size={16}
                aria-hidden="true"
                className="shrink-0"
              />
              This paste would make your message too long.{" "}
              {canAttach && !editing.target
                ? "Shorten it or attach the text as a file."
                : "Shorten the text and try again."}
            </p>
          )}
          {(error || editing.error) && (
            <div className="buzz-composer-error flex flex-wrap items-center gap-x-2 gap-y-1">
              <p role="alert" className="m-0 flex items-start gap-1">
                <WarningCircleIcon
                  size={16}
                  aria-hidden="true"
                  className="shrink-0"
                />
                {error ?? editing.error}
              </p>
              {error && error === failedSend && !editing.target && (
                <Button
                  size="sm"
                  variant="subtle"
                  type="button"
                  onClick={() => void send(true)}
                >
                  Try again
                </Button>
              )}
            </div>
          )}
          {stickyPicks && (pickReadPending || pickReadFailed) && (
            <div className={pickReadFailed ? undefined : "sr-only"}>
              <LoadingRegion
                pending={pickReadPending}
                label="Loading saved model and effort…"
                statusVisibility="screen-reader"
                feedback={
                  pickReadFailed ? (
                    <div>
                      <p role="alert">
                        Could not read saved model and effort for this chat on
                        this device. Retry before sending.
                      </p>
                      <Button
                        type="button"
                        disabled={pickReadPending}
                        onClick={() => void refreshPicks()}
                      >
                        Retry saved choices
                      </Button>
                    </div>
                  ) : undefined
                }
              >
                {null}
              </LoadingRegion>
            </div>
          )}
          {pickStorageFailed && (
            <p role="alert">
              Could not save model and effort for this chat on this device. The
              current choices remain until this composer closes.
            </p>
          )}
          {!editing.target &&
            !submission &&
            (accepted || conflict || storageFailed) && (
              <div>
                <p role="alert">
                  {accepted
                    ? "Message accepted. Could not update the saved draft. Retry cleanup before sending again."
                    : storageFailed
                      ? "Could not save this draft on this device. Your edits are kept here."
                      : "This draft changed elsewhere. Your edits are kept here; choose which draft to keep."}
                </p>
                {accepted ? (
                  <Button type="button" onClick={() => finishDraft(accepted)}>
                    Retry draft cleanup
                  </Button>
                ) : conflict ? (
                  <>
                    <Button type="button" onClick={() => resolveDraft(false)}>
                      Load saved draft
                    </Button>
                    <Button type="button" onClick={() => resolveDraft(true)}>
                      Keep my draft
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    onClick={() => persist(valueRef.current)}
                  >
                    Retry draft save
                  </Button>
                )}
              </div>
            )}
          {editing.retryable && (
            <>
              <p role="status">Your edit is still in the outbox.</p>
              <Button
                type="button"
                disabled={editDisabled}
                onClick={editing.retry}
              >
                Retry edit
              </Button>
            </>
          )}
          {(error || editing.error) && emojiCatalog.status === "error" && (
            <Button
              type="button"
              disabled={editingDisabled}
              onClick={() => {
                void session.emoji.refresh().then(() => {
                  if (
                    input.current?.isConnected &&
                    session.emoji.snapshot().status === "ready"
                  ) {
                    setError(undefined);
                    editing.clearError();
                  }
                });
              }}
            >
              Retry message preparation
            </Button>
          )}
        </form>
      </ComposerDockSlot>
      {active && linkEdit && (
        <ComposerLinkDialog
          edit={linkEdit}
          input={input}
          finalFocus={() => (permitted.current ? input.current : false)}
          disabled={editingDisabled}
          close={() => setLinkEdit(null)}
        />
      )}
    </SelectedMentionContext.Provider>
  );
}
