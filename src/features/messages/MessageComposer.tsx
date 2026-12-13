import { ForwardDisclosure } from "./ForwardDisclosure";

import {
  pageComposerDefault,
  usePluginComposerDefault,
} from "./composer-default";
import { useComposerForward } from "./ComposerForward";
import { draftEditorId, traceDraft } from "../../shared/draft-diagnostics";

import { useChatLinkSharing } from "./useChatLinkSharing";
import { useGifDraftPreview } from "../../bundled/emoji/GifDraftPreview";

import { restoreChatLinks } from "./composer-chat-cards";

import { useConversationPresentation } from "../conversation/ConversationPresentation";
import { TypingPresentation } from "../conversation/typing-presentation";
import { useTypingBroadcast } from "./useTypingBroadcast";
import { TypingIndicator } from "./TypingIndicator";
import { useComposerDockRef, useComposerScope } from "./composer-overlay";
import { useComposerWrites } from "./composer-writes";
import { LayerAddressContext } from "./view-layer";
import { threadDraftKey } from "./reply-target";
import { useEffectEvent } from "react";
import { useMessageEditScope } from "./MessageEditScope";

import { useMessageDeletion } from "./MessageManagement";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { writeClipboardText } from "../../shared/clipboard";

import { DraftMentionRoster } from "./draft-mention-roster";
import {
  FixedDirectMessage,
  outsideMentionReferences,
  pickedAgents,
  mentionAdmission,
  mentionChannel,
  pastedMentionRecipient,
} from "./mention-admission";

import { composerChips, readComposerSnapshot } from "./composer-document";
import { useMessageEdit, lastEditableMessage } from "./useMessageEdit";
import { messageEditText } from "./message-edit";
import { MEDIA_TARGET_TAG, type ChannelMessage } from "../relay/contracts";
import { useListedChannel } from "../relay/listed-channel";

import { useFileDrop } from "./use-file-drop";

import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useBringAgents } from "./useBringAgents";
import { useOutsideMentions } from "./useOutsideMentions";

import { ComposerRecoveryNotice } from "./ComposerRecoveryNotice";
import { useOldAgentMentions } from "./useOldAgentMentions";
import { useKnownAgentPubkeys } from "../agents/use-known";
import { knownAgentPubkeys } from "../agents/known";
import {
  latestOwnMessage,
  seedAgents,
  seedEvidenceSettled,
  seedMentions,
} from "./remembered-mentions";
import { rememberAgentsPreference } from "./mention-preferences";
import { useSendWithModEnterPreference } from "./send-key-preference";
import { useEditWithUpArrowPreference } from "./edit-key-preference";

import { useChosenAgent } from "../solo/default-agent";
import { soloAudience } from "../solo/recipients";

import { useAgentChoices } from "../agents/use-choices";
import {
  soloAgentsOnly,
  soloHasPeople,
  soloRoster,
  useSoloMembers,
} from "../solo/people";
import {
  ChatCircleIcon,
  LockIcon,
  PaperclipIcon,
} from "../../shared/design-system/icons/index";
import { channelIcon } from "../channels/channel-icon";

import { useVoiceCapture } from "./useVoiceCapture";

import { useSettledLinks } from "./ComposerLinkPreviews";
import {
  MAX_ATTACHMENT_FILES,
  uploadedItem,
  useAttachmentDraft,
} from "./attachment-draft";
import { useBackgroundSendPending } from "./background-upload";

import { splitPartition } from "../relay/partition";
import {
  attachmentMarkdown,
  imetaAttachments,
  validateUploadResult,
} from "../relay/attachments";
import {
  useContext,
  useEffect,
  useCallback,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { fullSession } from "./composer-session";

import {
  conflictDraftKey,
  draftRetirementCursor,
  draftWasRetired,
  parseDraftView,
  readView,
  writeView,
  viewRevision,
  viewScopePurgeToken,
  replaceViewRevision,
  retireViewDraft,
  subscribeView,
} from "../../shared/view-state";
import styles from "./Messages.module.css";
import { messageViewKey } from "./view-key";
import { usesLargeEmojiPresentation } from "./emoji-size";
import {
  legacyFollowupDraft,
  mentionDraft,
  hostComposerProvenance,
  type MentionDraft,
  type MentionRecipient,
} from "./mention-draft";
import { useShowingDraft } from "./draft-places";

import { ComposerAccessories } from "../conversation/ComposerAccessories";

import { useMarkdownAsTypedPreference } from "./markdown-input-preference";
import { AgentsContext, useSessionState } from "../agents/react";
import type { DraftPicks } from "./ComposerModels";
import type { MentionPicks } from "../relay/messages";

import { useCompletionEditor } from "../conversation/useCompletionEditor";

import type { AnnotationMenuRequest } from "./composer-dom";

import { composerMarkdown } from "./composer-markdown";
import type {
  ComposerInputElement,
  ComposerLinkEdit,
  ComposerFormat,
} from "./composer-dom";
import { TargetOpenerProvider } from "../conversation/opener";

import { followUpQueue } from "./follow-up-queue";

import {
  carryHeldDraft,
  endRelease,
  StillHeld,
  useReplyHold,
} from "./reply-hold";
import { useScheduledEditRequest } from "./ScheduleSend";
import { foldMessages } from "../relay/fold";
import type { ScheduledSend } from "../relay/scheduled-sends";
import type {
  MessageComposerProps,
  OwnedComposerProps,
} from "./MessageComposer.types";
import {
  pendingDraftSaves,
  flushPendingDraft,
  type DraftSaveResult,
  registerDraftSave,
} from "./composer-draft-saves";
import {
  noChannels,
  untouchedDraft,
  noSubscription,
  wellFormedRecipient,
  routedKey,
  cannotOpen,
} from "./composer-helpers";
import {
  recoveryFor,
  type AcceptedDraft,
  type RecoveredSend,
  takeMissedRecovery,
  errorForRecovery,
  subscribeRecovery,
  missedRecovery,
} from "./composer-send-recovery";
import { useLatestCallbacks, useEqualList } from "./composer-hooks";
import { RecipientAvatars } from "./RecipientAvatars";
import { ComposerDockSlot } from "./ComposerDockSlot";

import { useComposerPicks } from "./use-composer-picks";
import { useComposerFocus } from "./use-composer-focus";
import { useComposerInsertion } from "./use-composer-insertion";
import { renderComposerView } from "./composer-view";
import { composerSend } from "./composer-send";
export { flushPendingDraft } from "./composer-draft-saves";
export type { MessageComposerProps } from "./MessageComposer.types";

/** Safe to retarget through ordinary props; callers do not own internal remount keys. */
export function MessageComposer(
  props: MessageComposerProps & {
    evidenceOwner?: typeof hostComposerProvenance;
  },
) {
  return (
    <TargetComposer
      key={`${props.submission?.draftKey ?? ""}:${messageViewKey(
        props.session,
        props.scope,
        props.channelId,
        props.threadRootId,
      )}`}
      {...props}
    />
  );
}

function TargetComposer({
  evidenceOwner,
  ...props
}: MessageComposerProps & { evidenceOwner?: typeof hostComposerProvenance }) {
  const ownerProvenance = evidenceOwner === hostComposerProvenance;
  const hold = useReplyHold();
  // The confirmed target's composer takes the held text before it shows its
  // draft. It can mount long after the release, once its thread loads.
  const heldKey = props.submission ? undefined : hold.draftKey;
  const release = !hold.held && heldKey ? hold.release : undefined;
  // Nothing to carry only if the slot is empty and no mounted composer can
  // still save an edit to it.
  const empty = () =>
    !!heldKey &&
    viewRevision(props.scope, heldKey) == null &&
    !pendingDraftSaves.has(`${props.scope}:${heldKey}`);
  const [carried, setCarried] = useState(() => (empty() ? release : undefined));
  const carrying = release !== undefined && carried !== release;
  // A held composer stays, with its focus, until its text has moved. So does
  // text that could not move yet, so it never leaves the screen.
  const shownHeld = useRef(false);
  const [stuck, setStuck] = useState<number>();
  const keepHeld = carrying && (shownHeld.current || stuck === release);
  // Held text has its own draft; a release reopens the target's.
  const key = (hold.held || keepHeld) && hold.draftKey ? hold.draftKey : "";
  // A carry that failed tries again once the held text is saved again.
  const [, retry] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!heldKey || !carrying || stuck !== release) return;
    return subscribeView(props.scope, retry, heldKey);
  }, [props.scope, heldKey, carrying, stuck, release]);
  useLayoutEffect(() => {
    shownHeld.current = hold.held;
    if (release === undefined || !heldKey) return;
    if (carrying) {
      if (
        flushPendingDraft(props.scope, heldKey) &&
        carryHeldDraft(
          props.scope,
          heldKey,
          props.threadRootId
            ? threadDraftKey(
                props.channelId,
                props.threadRootId,
                props.sourceRootId,
              )
            : `draft:${props.channelId}`,
        )
      )
        setCarried(release);
      else setStuck(release);
    }
    if (empty()) endRelease(release);
  });
  if (carrying && !keepHeld) return null;
  return (
    // The same tree either way, so the held composer is not remounted. Tools
    // and dialogs inside it see the hold but not the held draft.
    <StillHeld active={keepHeld}>
      <TypingPresentation active key={key}>
        <TargetOpenerProvider
          canOpen={props.canOpenLink}
          open={props.onOpenLink}
        >
          {props.ownSoloConversation ? (
            <PersonalComposer
              {...props}
              ownerProvenance={ownerProvenance}
              heldSlot={hold.draftKey}
              workspaceDefault={hold.composerDefault}
            />
          ) : (
            <Composer
              {...props}
              ownerProvenance={ownerProvenance}
              heldSlot={hold.draftKey}
              workspaceDefault={hold.composerDefault}
            />
          )}
        </TargetOpenerProvider>
      </TypingPresentation>
    </StillHeld>
  );
}
function PersonalComposer(props: OwnedComposerProps) {
  const { session, channelId, submission, agentFilter } = props;
  const choices = useAgentChoices(session, true, true);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const agentPubkeys = useKnownAgentPubkeys(session, profiles);
  const members = useListedChannel(
    session.channels,
    channelId,
    (channel) => channel?.members,
  );
  // A saved chat keeps its people; agents are only the owner's available ones.
  const roster = useMemo(
    () =>
      submission
        ? agentFilter
          ? choices.selectable.filter((agent) => agentFilter(agent.pubkey))
          : choices.selectable
        : soloRoster(
            members,
            session.viewer,
            profiles,
            agentPubkeys,
            choices.selectable,
          ),
    [
      submission,
      agentFilter,
      choices.selectable,
      members,
      agentPubkeys,
      profiles,
      session.viewer,
    ],
  );
  // The agents still loading may include the name a Space was typed for. That
  // pending mention resolves against the first roster committed once they
  // settle. Each loading period has its own promise: a Retry after a failed
  // read must not hand out the one the failure settled with an empty roster.
  const loading = choices.pending && choices.status !== "ready";
  const settling = useRef<{
    promise: Promise<readonly MentionRecipient[]>;
    resolve: (roster: readonly MentionRecipient[]) => void;
  }>(undefined);
  if (loading && !settling.current) {
    let resolve!: (roster: readonly MentionRecipient[]) => void;
    const promise = new Promise<readonly MentionRecipient[]>((done) => {
      resolve = done;
    });
    settling.current = { promise, resolve };
  }
  const pending = loading ? settling.current?.promise : undefined;
  useLayoutEffect(() => {
    if (loading || !settling.current) return;
    settling.current.resolve(roster);
    settling.current = undefined;
  }, [loading, roster]);
  const value = useMemo(
    () => ({ recipients: roster, ...(pending ? { pending } : {}) }),
    [roster, pending],
  );

  return (
    <DraftMentionRoster.Provider value={value}>
      <Composer {...props} />
    </DraftMentionRoster.Provider>
  );
}

function Composer({
  heldSlot,
  workspaceDefault,
  session,
  extensions,
  scope,
  channelId,
  channelName,
  forwardAudience,
  label: customLabel,
  placeholder,
  onSend,
  onCommand,
  onDraftSaved,
  onFocusedRemoval,
  editMessages,
  onOpenLink,
  canOpenLink,
  threadRootId,
  sourceRootId,
  threadSeed: historySeed,
  replyParentId,
  mediaTargetUrl,
  replyContext,
  mediaTimeSeconds,
  clearMediaTime,
  autoFocus = false,
  focusRequest,
  hideMediaTimeIndicator = false,
  disabled: requestedDisabled = false,
  submission,
  soloConversation,
  ownSoloConversation = false,
  defaultMention: pageDefaultMention,
  shown = true,
  requireMention = false,
  chatPresentation = false,
  inviteAgents = false,
  trailingTool,
  workspace,
  ownerProvenance,
}: OwnedComposerProps) {
  const active = useConversationPresentation();
  // Previews replace the list on every message; subscribe to this channel's facts.
  const listed =
    session.channels?.get || soloConversation ? session.channels : undefined;
  const channels = () => (listed?.list() ?? noChannels).channels;
  const writable = useListedChannel(
    listed,
    channelId,
    (channel) => !!channel && !channel.readOnly && !channel.archived,
  );
  const readOnly = !submission && !!session.channels?.get && !writable;
  const { cached, readingOnly } = useComposerWrites(
    session,
    channelId,
    soloConversation,
  );
  const disabled = requestedDisabled || readOnly;
  // A held page still takes typing; nothing sends until it confirms where.
  const hold = useReplyHold();
  const replyHeld = hold.held;
  const heldDraftKey = replyHeld && !submission ? heldSlot : undefined;
  const sendHeld = useRef(replyHeld);
  sendHeld.current = replyHeld;
  const [sending, setSending] = useState(false);
  const sendAttempt = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => sendAttempt.current?.abort(), []);
  useLayoutEffect(() => {
    if (disabled || !active || replyHeld) sendAttempt.current?.abort();
  }, [disabled, active, replyHeld]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retargeting invalidates an in-flight send, not the root-keyed draft.
  useLayoutEffect(
    () => () => sendAttempt.current?.abort(),
    [replyParentId, mediaTargetUrl],
  );
  const inputId = useId();
  const forwardDisclosureId = useId();
  const threadKey = threadRootId
    ? threadDraftKey(channelId, threadRootId, sourceRootId)
    : undefined;
  const draftKey =
    heldDraftKey ?? submission?.draftKey ?? threadKey ?? `draft:${channelId}`;
  // Held text can still wait in the composer that this one replaces.
  useState(() => heldDraftKey && flushPendingDraft(scope, heldDraftKey));
  const [admitting, setAdmitting] = useState(false);
  const admission = useRef(false);
  const live = useRef(true);
  const permitted = useRef(!disabled);
  permitted.current = !disabled && active;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const mentionRoster = useContext(DraftMentionRoster)?.recipients;
  const fixedDm = useContext(FixedDirectMessage);
  // A pending mention settles after later renders; admit it against the roster then.
  const currentRoster = useRef(mentionRoster);
  currentRoster.current = mentionRoster;
  const solo = !!soloConversation || ownSoloConversation;
  // Only a saved Solo chat subscribes; other composers never read this.
  const { withPeople, agentsOnly } = useSoloMembers(
    session,
    channelId,
    solo && !submission,
  );
  const channelType = useListedChannel(
    listed,
    channelId,
    (channel) => channel?.channelType,
  );
  const dmMembers = useListedChannel(listed, channelId, (channel) =>
    channel?.channelType === "dm" ? channel.members : undefined,
  );
  // A DM or Solo chat is one conversation; elsewhere a top-level message
  // starts a thread of its own.
  const startsThread =
    !threadRootId && !solo && channelType !== "dm" && channelType !== "solo";
  const host = fullSession(session);
  const agentChoices = inviteAgents || solo;
  // A top-level composer whose page supplies no default takes the first
  // plugin's (see ComposerDefault), ahead of the viewer's latest message. A
  // workspace's main composer, thread or not, takes the workspace's instead.
  const workspaceDefaults = useMemo(
    () =>
      workspaceDefault ? pageComposerDefault(workspaceDefault) : undefined,
    [workspaceDefault],
  );
  const composerDefaults = workspaceDefaults ?? extensions?.composerDefaults;
  const pluginSeeds =
    !!composerDefaults &&
    !pageDefaultMention &&
    (!!workspaceDefaults || !threadRootId) &&
    !submission;
  const pluginDefault = usePluginComposerDefault(
    composerDefaults,
    session,
    channelId,
    pluginSeeds,
    agentChoices,
    mentionRoster,
  );
  const defaultMention = pageDefaultMention ?? pluginDefault;
  // Once that default can be tagged, it stands in for the thread's history
  // seed, as it does for the channel window's.
  const threadSeed = pluginSeeds && defaultMention ? undefined : historySeed;
  const recoveryKey = `${scope}:${draftKey}`;
  const sendPending = useBackgroundSendPending(session, recoveryKey);
  const [accepted, setAccepted] = useState(() => {
    if (submission) return;
    const recovery = recoveryFor(session);
    const pending = recovery.get(recoveryKey);
    const current = viewRevision(scope, draftKey);
    if (pending && current !== undefined && current !== pending.revision) {
      recovery.delete(recoveryKey); // Deleted or replaced while unmounted.
      return;
    }
    return pending;
  });
  const [initialRevision] = useState(() => viewRevision(scope, draftKey));
  const [purgeToken] = useState(() => viewScopePurgeToken(scope));
  const revision = useRef(initialRevision);
  const [initialCursor] = useState(() =>
    draftRetirementCursor(scope, draftKey),
  );
  const savedCursor = useRef(initialCursor);
  // A losing edit belongs to this window until the user resolves it.
  const conflictKey = useMemo(
    () => conflictDraftKey(scope, draftKey),
    [scope, draftKey],
  );
  const [conflictOnOpen] = useState(() => {
    if (submission || accepted || purgeToken === undefined) return;
    try {
      const raw = sessionStorage.getItem(conflictKey);
      if (!raw) return;
      const split = raw.indexOf("\n");
      if (split < 0) return { stale: raw };
      const savedRevision = raw.slice(split + 1);
      const [savedPurgeToken, savedCursor] = JSON.parse(raw.slice(0, split));
      const cursor = typeof savedCursor === "number" ? savedCursor : undefined;
      if (
        savedRevision === initialRevision ||
        savedPurgeToken !== purgeToken ||
        draftWasRetired(scope, draftKey, savedRevision, cursor)
      )
        return { stale: raw };
      const saved = parseDraftView(savedRevision);
      if (saved && saved !== "oversized")
        return {
          draft: mentionDraft(saved.value),
          revision: savedRevision,
          cursor,
        };
    } catch {
      // The canonical draft remains available if session storage is blocked.
    }
  });
  const reopenedConflict = conflictOnOpen?.draft;
  const staleConflict = conflictOnOpen?.stale;
  useLayoutEffect(() => {
    if (!staleConflict) return;
    try {
      if (sessionStorage.getItem(conflictKey) === staleConflict)
        sessionStorage.removeItem(conflictKey);
    } catch {
      // The discarded backup cannot be recovered.
    }
  }, [conflictKey, staleConflict]);
  const conflictDraft = useRef<
    | {
        draft: MentionDraft;
        saved?: {
          draft: MentionDraft;
          revision: string;
          cursor: number | undefined;
        };
      }
    | undefined
  >(
    conflictOnOpen?.draft
      ? { draft: conflictOnOpen.draft, saved: conflictOnOpen }
      : undefined,
  );
  const flushConflict = useCallback(() => {
    const pending = conflictDraft.current;
    if (!pending || pending.draft === pending.saved?.draft) return;
    if (purgeToken === undefined || viewScopePurgeToken(scope) !== purgeToken)
      return;
    try {
      const saved =
        pending.draft === draftAtRevision.current
          ? revision.current
          : undefined;
      const raw = saved ?? JSON.stringify(pending.draft);
      const cursor =
        saved == null
          ? draftRetirementCursor(scope, draftKey)
          : savedCursor.current;
      sessionStorage.setItem(
        conflictKey,
        `${JSON.stringify([purgeToken, cursor])}\n${raw}`,
      );
      pending.saved = { draft: pending.draft, revision: raw, cursor };
    } catch {
      // Keep the edit available in the mounted editor if storage fails.
    }
  }, [conflictKey, draftKey, purgeToken, scope]);
  function forgetConflict() {
    if (!conflictDraft.current) return;
    conflictDraft.current = undefined;
    try {
      sessionStorage.removeItem(conflictKey);
    } catch {
      // A successful canonical save also supersedes an identical backup.
    }
  }
  const [diagnosticEditor] = useState(draftEditorId);
  function diagnose(
    operation: Parameters<typeof traceDraft>[2],
    expected: string | null | undefined,
    current: string | null | undefined,
    next = JSON.stringify(valueRef.current),
  ) {
    traceDraft(scope, draftKey, operation, diagnosticEditor, {
      expected,
      current,
      next,
      flags:
        Number(dirty.current) |
        (Number(writing.current) << 1) |
        (Number(!!sendAttempt.current) << 2),
    });
  }
  // Whether this mount seeded the shortcut's initial text, rather than
  // restoring a saved draft that may already have had its tag removed.
  const [seededKey] = useState(() =>
    !accepted?.next &&
    !reopenedConflict &&
    !submission?.recoveredDraft &&
    (revision.current === null || revision.current === "null")
      ? draftKey
      : undefined,
  );
  // `dirty`: an edit that is not in storage. `edited`: typed in since the
  // draft was last loaded, saved or not.
  const dirty = useRef(!!reopenedConflict);
  const edited = useRef(!!reopenedConflict);
  const writing = useRef(false);
  const [conflict, setConflict] = useState(!!reopenedConflict);
  // A shown conflict protects the text until the user resolves it, whatever
  // the draft's saved state was when it was raised.
  function reportConflict(draft = valueRef.current) {
    dirty.current = true;
    // Only a distinct edit needs a backup when the shared draft is absent.
    if (
      !conflictDraft.current &&
      (viewRevision(scope, draftKey) !== null ||
        JSON.stringify(draft) !== revision.current)
    ) {
      conflictDraft.current = { draft };
      flushConflict();
    }
    setConflict(true);
  }
  const [storageFailed, setStorageFailed] = useState(false);
  // A composer with nothing saved starts with the agents the viewer's latest
  // message in its conversation notified, in memory only: a draft is saved
  // once the user types, removes a mention or sends here, and relay history,
  // not that draft, is what every device seeds from. ThreadPanel supplies a
  // thread's message; the other composers read their channel window. The
  // seed is this mount's initial draft, not an editor reset: a StrictMode
  // remount between effects would undo one.
  const seedsFromWindow = !submission && !threadRootId && !defaultMention;
  const windowSeed = () => {
    const window = session.channels.window?.(channelId);
    return window?.status === "ready" && session.viewer
      ? latestOwnMessage(session.viewer, window.rows)
      : undefined;
  };
  const seedKey = (source: Pick<ChannelMessage, "id">) =>
    `${draftKey}\n${source.id}`;
  const [initial] = useState(() => {
    if (reopenedConflict)
      return { value: reopenedConflict, applied: undefined, automatic: false };
    const stored = mentionDraft(
      accepted?.next ??
        submission?.recoveredDraft ??
        readView<unknown>(scope, draftKey, submission?.initialDraft ?? ""),
    );
    // A follow-up an earlier release saved is this composer's prefill, not
    // the user's draft: history seeds it now, and the first save replaces it.
    const saved = restoreChatLinks(
      legacyFollowupDraft(stored) ? mentionDraft("") : stored,
    );
    // An own Solo chat alone with agents seeds its toolbar, not the text.
    const source =
      threadSeed ??
      (seedsFromWindow && !(ownSoloConversation && agentsOnly && !withPeople)
        ? windowSeed()
        : undefined);
    if (!source || submission || !untouchedDraft(saved))
      return { value: saved, applied: undefined, automatic: false };
    // A seed from settled evidence is final; one taken while agent evidence
    // is partial stays provisional, replaced as names resolve (see the seed
    // effect below).
    const applied = seedEvidenceSettled(session, source)
      ? seedKey(source)
      : undefined;
    const seed = seedMentions(session, source);
    return seed.recipients.length
      ? { value: seed, applied, automatic: true }
      : { value: saved, applied, automatic: false };
  });
  const [value, updateDraft] = useState(initial.value);
  // The seed applied, or settled by the user's edit, for this draft key and
  // message, and whether content the user put in has closed seeding, each
  // until the composer is shown again.
  const seedApplied = useRef<string | undefined>(initial.applied);
  const seedClosed = useRef(false);
  // The draft as this composer last prefilled it; the user's edits clear it.
  const automaticTag = useRef<string | undefined>(
    initial.automatic ? JSON.stringify(initial.value) : undefined,
  );
  const chatCards = value.chatCards;
  const gifs = value.gifs;
  const editorDraft = useMemo(() => {
    if (!value.chatCards && !value.gifs) return value;
    const { chatCards: _cards, gifs: _gifs, ...caption } = value;
    return caption;
  }, [value]);
  const draft = value.text;
  const forwarded = useComposerForward(
    session,
    value.forward,
    channelId,
    draft,
  );
  const recipientKey = JSON.stringify(
    value.recipients.map(({ pubkey, name }) => ({ pubkey, name })),
  );
  const recipients = useMemo(
    () => JSON.parse(recipientKey) as readonly MentionRecipient[],
    [recipientKey],
  );
  const valueRef = useRef(value);
  const draftAtRevision = useRef(value);
  // Only a composer holding nothing but its own prefill reads its window, so
  // typing never rescans the history and the always-mounted composers
  // subscribe only while they could seed. Nothing is loaded here: the host
  // owns the window.
  const presented = active && shown;
  const presentedRef = useRef(presented);
  presentedRef.current = presented;
  useEffect(
    () => () => {
      presentedRef.current = false;
    },
    [],
  );
  useShowingDraft(scope, draftKey, presented);
  const seeking =
    seedsFromWindow &&
    presented &&
    ((!value.recipients.length && !value.text.trim()) ||
      (automaticTag.current !== undefined &&
        automaticTag.current === JSON.stringify(value)));
  const subscribeRows = useCallback(
    (listener: () => void) =>
      seeking
        ? (session.channels.subscribeWindow?.(channelId, listener) ??
          noSubscription())
        : noSubscription(),
    [seeking, session.channels, channelId],
  );
  const windowSource = useSyncExternalStore(subscribeRows, () =>
    seeking ? windowSeed() : undefined,
  );
  const seedSource = threadSeed ?? windowSource;
  // Agent evidence (profiles, the inventory) re-runs the seed effect below
  // while a seed is pending, so no composer re-renders per profile batch or
  // library transition once it has seeded or holds the user's content.
  const seedPending =
    !!seedSource &&
    !seedClosed.current &&
    seedApplied.current !== seedKey(seedSource);
  useSyncExternalStore(
    seedPending ? session.profiles.subscribe : noSubscription,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  useSyncExternalStore(
    seedPending ? session.agentChoices.subscribe : noSubscription,
    session.agentChoices.snapshot,
    session.agentChoices.snapshot,
  );
  const {
    picksSnapshot,
    unsavedDraft,
    unsavedPicks,
    stickyPicks,
    setPicks,
    committedPicks,
    reusePicks,
    pendingPickRead,
    picksRevision,
    pickReadFailed,
    pendingPickSaves,
    awaitingPickCommit,
    pickReadPending,
    picks,
    picksLoaded,
    changePicks,
    refreshPicks,
    pickStorageFailed,
  } = useComposerPicks({
    scope,
    channelId,
    submission,
    ownSoloConversation,
    live,
  });
  // Solo, alone with agents: the toolbar holds who hears the message unless
  // its text opens with a tag, and keeps at least one agent unless a tag
  // addresses the draft.
  const [routed, setRouted] = useState<readonly MentionRecipient[]>([]);
  // Removing the toolbar's last agent while tags address the draft sets the
  // remembered agents aside for it: the main agent stands in if the tags go.
  const [replacedKey, setReplacedKey] = useState<string>();
  const replaced = replacedKey === draftKey;
  const resolvedPicks = useRef<
    | {
        source: typeof picksSnapshot;
        pubkeys: readonly string[];
        value: MentionPicks | null;
        error: string | undefined;
      }
    | undefined
  >(undefined);
  const agents = useContext(AgentsContext);
  /** Who a draft may address here now, the owner's agents from their other
   * communities included. */
  const admits = () =>
    mentionAdmission(
      session,
      channelId,
      agentChoices,
      currentRoster.current,
      new Set((agents?.joinable() ?? []).map((agent) => agent.pubkey)),
    );
  const sessionPlace = useMemo(
    () => ({
      channelId,
      ...(!solo &&
      channelType !== "dm" &&
      channelType !== "solo" &&
      threadRootId
        ? { root: threadRootId }
        : {}),
    }),
    [channelId, solo, channelType, threadRootId],
  );
  // A one-to-one DM wakes its other member without an explicit mention.
  // Include that session in both the rendered state and late send rechecks.
  const sessionTargets = (pubkeys: readonly string[]) =>
    dmMembers?.length === 2
      ? [
          ...new Set([
            ...pubkeys,
            ...dmMembers.filter((key) => key !== session.viewer),
          ]),
        ]
      : pubkeys;
  // Read at send time, as `addressed` is rendered. A reference addresses
  // nobody, so it goes along with whoever the message is for.
  const sendRecipients = () => {
    const { text, recipients: typed } = valueRef.current;
    return routing
      ? soloAudience(text, typed, routed, (key) => !referenced(key)).recipients
      : typed;
  };
  const compactingNow = (
    recipients = sendRecipients().map((item) => item.pubkey),
  ) =>
    sessionTargets(recipients).some((pubkey) => {
      const key = agents?.find(pubkey)?.key;
      return !!key && agents?.sessionState(key, sessionPlace) === "compacting";
    });

  const caret = useRef<number | undefined>(undefined);
  const input = useRef<ComposerInputElement>(null);
  useComposerFocus({
    input,
    heldSlot,
    autoFocus,
    submission,
    disabled,
    replyHeld,
  });
  const hasFocused = useRef(false);
  const linkSharing = useChatLinkSharing(
    fullSession(session),
    channelId,
    () => {
      if (permitted.current) input.current?.focus();
    },
  );
  const bringing = useBringAgents(session, agents, channelId, () => {
    if (permitted.current) input.current?.focus();
  });
  const outside = useOutsideMentions({
    session,
    channelId,
    channelName,
    recipients: value.recipients,
    sending: sending || admitting,
    focusComposer: () => {
      if (permitted.current) input.current?.focus();
    },
  });
  const oldAgents = useOldAgentMentions(agents, () => {
    if (permitted.current) input.current?.focus();
  });
  useEffect(() => {
    const editor = input.current;
    if (!focusRequest || !editor) return;
    // A new editor starts after its saved draft; a retained editor owns its caret.
    if (!hasFocused.current)
      editor.setSelectionRange(editor.value.length, editor.value.length);
    editor.focus();
  }, [focusRequest]);
  const restoreSelection = useRef<{ start: number; end: number } | undefined>(
    undefined,
  );
  const [linkEdit, setLinkEdit] = useState<ComposerLinkEdit | null>(null);
  if (!active && linkEdit) setLinkEdit(null);
  const { enabled: markdownAsTyped } = useMarkdownAsTypedPreference();
  const [activeFormats, setActiveFormats] = useState<readonly ComposerFormat[]>(
    [],
  );
  const sendWithModEnter = useSendWithModEnterPreference();
  const editWithUpArrow = useEditWithUpArrowPreference();
  const pendingDraftSave = useRef<{
    timer: ReturnType<typeof setTimeout>;
    draft: MentionDraft;
    save(): DraftSaveResult;
  }>(null);
  const cancelDraftSave = useCallback(() => {
    const pending = pendingDraftSave.current;
    if (!pending) return;
    pendingDraftSave.current = null;
    clearTimeout(pending.timer);
    return pending;
  }, []);
  const flushDraft = useCallback(() => {
    const result = cancelDraftSave()?.save();
    flushConflict();
    return result ?? (conflictDraft.current ? "changed" : undefined);
  }, [cancelDraftSave, flushConflict]);
  useLayoutEffect(() => {
    if (!presented) flushDraft();
  }, [presented, flushDraft]);
  useLayoutEffect(() => {
    const unregister = registerDraftSave(recoveryKey, flushDraft);
    const hide = () => {
      if (document.visibilityState === "hidden") flushDraft();
    };
    const unload = () => flushDraft();
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", unload);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", unload);
      unregister();
      flushDraft();
    };
  }, [flushDraft, recoveryKey]);

  const saveDraft = (
    next: MentionDraft,
    source: "action" | "editor" | "prefill" = "action",
  ) => {
    const { chatCards, forward, gifs } = valueRef.current;
    if (chatCards || forward !== undefined || gifs)
      next = restoreChatLinks({
        ...next,
        ...(chatCards ? { chatCards: next.chatCards ?? chatCards } : {}),
        ...(forward !== undefined
          ? { forward: next.forward !== undefined ? next.forward : forward }
          : {}),
        ...(gifs ? { gifs: next.gifs ?? gifs } : {}),
      });
    else next = restoreChatLinks(next);
    if (
      source === "action" &&
      JSON.stringify(next) === JSON.stringify(valueRef.current)
    )
      return;
    valueRef.current = next;
    updateDraft(next);
    if (source === "prefill" || editing.target || replacingRef.current) return;

    if (submission) {
      // Submission recovery checks the durable prompt before restoring a
      // rejected send. It must see newer edits made in another window.
      unsavedDraft.current = !writeView(scope, draftKey, next);
      submission.unsaved?.(
        unsavedDraft.current || unsavedPicks.current.size > 0,
      );
      submission.onDraftChange?.(next);
      return;
    }
    cancelDraftSave();
    dirty.current = true;
    edited.current = true;
    if (conflictDraft.current) conflictDraft.current.draft = next;
    else if (conflict && !accepted) reportConflict(next);
    if (conflict || conflictDraft.current || accepted) return;
    if (source === "editor")
      pendingDraftSave.current = {
        timer: setTimeout(flushDraft, 300),
        draft: next,
        save: () => persist(next),
      };
    else persist(next);
  };
  function persist(
    next: MentionDraft,
    expected = revision.current,
    acceptedDraft?: AcceptedDraft,
  ) {
    const currentPurgeToken = viewScopePurgeToken(scope);
    if (currentPurgeToken !== undefined && currentPurgeToken !== purgeToken)
      return "changed";
    const serialized = JSON.stringify(next);
    const current = viewRevision(scope, draftKey);
    diagnose("persist", expected, current, serialized);
    if (acceptedDraft?.retiredByOwner && current === undefined) {
      setStorageFailed(true);
      return "failed";
    }
    writing.current = true;
    // Another writer can already have saved the same draft.
    let result = acceptedDraft?.retiredByOwner
      ? current === serialized
        ? "saved"
        : "changed"
      : acceptedDraft
        ? retireViewDraft(
            scope,
            draftKey,
            expected,
            serialized,
            acceptedDraft.retirementCursor,
          )
        : current === serialized
          ? "saved"
          : replaceViewRevision(scope, draftKey, expected, serialized);
    writing.current = false;
    const observed = viewRevision(scope, draftKey);
    if (
      result === "failed" &&
      observed !== undefined &&
      observed !== expected &&
      observed !== serialized
    )
      result = "changed";
    diagnose(result, expected, observed, serialized);
    if (result === "saved") {
      revision.current = serialized;
      draftAtRevision.current = next;
      savedCursor.current = draftRetirementCursor(scope, draftKey);
      forgetConflict();
      // Saved text has no unsaved edits left to protect: a later change made
      // elsewhere is loaded unless the user is in this composer.
      dirty.current = false;
    }
    if (result === "changed" && next === valueRef.current && dirty.current)
      reportConflict(next);
    else
      setConflict((alreadyConflicted) =>
        result === "saved" ? false : alreadyConflicted || result === "changed",
      );
    setStorageFailed(result === "failed");
    return result;
  }
  const [error, setError] = useState<string>();
  // A send that failed and came back to the draft: its error offers Try again.
  const [failedSend, setFailedSend] = useState<string>();
  const [pasteTooLong, setPasteTooLong] = useState(false);
  const [attachmentError, setAttachmentError] =
    useState<Readonly<{ title: string; description: string }>>();
  /** Nothing was attached, for this one reason. */
  const refuseAttachment = (description: string) =>
    setAttachmentError({ title: "Could not attach file", description });
  const focusRestoredDraft = useRef(false);
  const beforeEdit = useRef<
    { value: MentionDraft; restore(): void } | undefined
  >(undefined);
  const restoreBeforeEdit = () => {
    const saved = beforeEdit.current;
    if (!saved) return;
    valueRef.current = saved.value;
    updateDraft(saved.value);
    saved.restore();
    focusRestoredDraft.current = true;
    beforeEdit.current = undefined;
    setError(undefined);
    caret.current = undefined;
    setLinkEdit(null);
    completion.invalidate();
  };
  const editing = useMessageEdit(session, restoreBeforeEdit);
  /** The scheduled message the composer is rewriting, its send time, the
   * reply parent and media target it keeps, and whether its files show as
   * chips (in `scheduledFiles`) rather than links in its text. */
  const [replacing, setReplacing] = useState<{
    id: string;
    at: number;
    parentId?: string;
    mediaTargetUrl?: string;
    chips?: true;
  }>();
  const replacingRef = useRef(replacing);
  replacingRef.current = replacing;
  /** The banner's send time, which opens the picker to change it. */
  const [replacingTime, setReplacingTime] = useState<HTMLElement | null>(null);
  const [retiming, setRetiming] = useState(false);
  const closeScheduledEdit = () => {
    replacingRef.current = undefined;
    setReplacing(undefined);
    scheduledFiles.store.clear();
    restoreBeforeEdit();
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: A changed draft or edit target retires feedback about the previous paste.
  useEffect(() => {
    // Clear only shown feedback. Even an unchanged value schedules a render
    // here, inside each keystroke's commit, so fast typing would never let
    // React's nested-update count reset (React error #185).
    if (pasteTooLong) setPasteTooLong(false);
  }, [draft, editing.target]);
  const editScope = useMessageEditScope();
  const editableRows = () =>
    editMessages ??
    editScope?.exactRows?.() ??
    (threadRootId
      ? []
      : (session.channels.window?.(channelId).rows ?? [])
    ).filter((row) => !row.threadRootId);
  // A member not yet known to be an agent (say, an unloaded profile) is a
  // person: routing stays off and mentions in the text decide.
  const routing =
    solo && !withPeople && agentsOnly && !editing.target && !replacing;
  /** A Solo chat only references a person outside it: that tag notifies
   * nobody, so it neither replaces the toolbar's agents nor joins them. Until
   * the session has read all its agents, an outside name may be the viewer's
   * agent, so it is named, not a reference: the send reads again. */
  function referenced(pubkey: string) {
    if (!solo) return false;
    const chat = mentionChannel(session, channelId);
    const agents = pickedAgents(session.agentChoices);
    return (
      !!agents &&
      !chat?.members?.includes(pubkey) &&
      outsideMentionReferences(chat, agents, pubkey)
    );
  }
  /** A DM or Solo chat adds no people, so the draft shows who it only names:
   * a DM's outside keys the strip doesn't speak for (a New message's
   * recipients are its roster), and a Solo chat's references. An edit adds no
   * recipients at all. */
  const place = mentionChannel(session, channelId);
  const namedOnly = editing.target
    ? []
    : place?.channelType === "dm"
      ? value.recipients.filter(
          (person) =>
            person.pubkey !== session.viewer &&
            !outside.covered.includes(person.pubkey) &&
            !(
              mentionRoster?.map((member) => member.pubkey) ?? place.members
            )?.includes(person.pubkey),
        )
      : value.recipients.filter((person) => referenced(person.pubkey));
  const outsidePlace =
    place?.channelType === "dm" ? "DM" : solo ? "chat" : "channel";
  const named = routing
    ? recipients.filter((person) => !referenced(person.pubkey))
    : recipients;
  /** Who hears this message: a draft that opens with a tag is for whoever it
   * tags; otherwise its tags join the toolbar's agents. */
  const routedAudience = routing
    ? soloAudience(
        draft,
        value.recipients.filter((person) => !referenced(person.pubkey)),
        routed,
        () => true,
      )
    : undefined;
  // True while the text's tags alone decide, so menu picks edit those tags.
  const tagsDecide = !routing || !!routedAudience?.opensWithTag;
  const addressed = routedAudience
    ? routedAudience.recipients.map(({ pubkey, name }) => ({ pubkey, name }))
    : named;
  // The agents a send addresses: model, effort and session controls are
  // offered for each, so a one-to-one DM with an agent always has them.
  const addressedKeys = sessionTargets(addressed.map((item) => item.pubkey));
  const sessionState = useSessionState(agents, addressedKeys, sessionPlace);
  const compacting = sessionState === "compacting";
  // An explicit pick stays with its draft across remounts. Saved chats clear
  // it on send and then seed from history; SoloDraft consumes it when a new
  // chat starts.
  const pillKey = `${draftKey}:agents`;
  const keepPick = (people: readonly MentionRecipient[] | null) => {
    writeView(scope, pillKey, people?.length ? people : null);
  };
  const choose = (people: readonly MentionRecipient[]) => {
    seededRoute.current = undefined;
    setReplacedKey(undefined);
    setRouted(people);
    keepPick(people);
  };
  // The viewer emptied the toolbar while other tags address the draft. Saved
  // as an empty pick, so the draft reopens without those agents.
  const setAside = () => {
    seededRoute.current = undefined;
    setRouted([]);
    writeView(scope, pillKey, []);
    setReplacedKey(draftKey);
  };
  const audience = routing
    ? {
        recipients: addressed,
        named: tagsDecide,
        only(people: readonly MentionRecipient[]) {
          if (!people.length) return;
          const team = people.map(({ pubkey, name }) => ({ pubkey, name }));
          // While tags in the text decide, a team replaces those tags, as a
          // pick edits them. Otherwise it replaces the toolbar's agents, and
          // tags further in the text still join them.
          if (!tagsDecide) choose(team);
          else {
            if (
              !replaceRecipients([
                ...team,
                ...recipients.filter((person) => referenced(person.pubkey)),
              ])
            )
              return;
            // Once the team's tags no longer open the text, they would join
            // the toolbar's agents; the team becomes those agents, so the
            // pick still reaches the team alone.
            const now = valueRef.current;
            if (
              !soloAudience<MentionRecipient>(
                now.text,
                now.recipients.filter((person) => !referenced(person.pubkey)),
                [],
                () => true,
              ).opensWithTag
            )
              choose(team);
          }
          // Typing resumes in the draft, at its caret.
          input.current?.focus();
        },
        toggle({ pubkey, name }: MentionRecipient) {
          // The menu offers agents only: a reference never joins the route.
          if (referenced(pubkey)) return;
          // A tag in the text is removed from the text, wherever it is, and
          // from the toolbar's agents if it is there too.
          if (!tagsDecide && named.some((person) => person.pubkey === pubkey)) {
            // The toolbar keeps at least one agent: with no other tag to
            // address the draft, its only agent stays, and so does its tag.
            if (
              routed.length === 1 &&
              routed[0]?.pubkey === pubkey &&
              !named.some((person) => person.pubkey !== pubkey)
            )
              return;
            if (
              !input.current?.replaceRecipients(
                recipients.filter((person) => person.pubkey !== pubkey),
              )
            )
              return;
            completion.invalidate();
            if (routed.some((person) => person.pubkey === pubkey)) {
              if (routed.length > 1)
                choose(routed.filter((person) => person.pubkey !== pubkey));
              else if (named.some((person) => person.pubkey !== pubkey))
                setAside();
            }
            return;
          }
          // While tags in the text decide, a pick edits those tags, so it
          // always changes who gets the message. Focus and the caret stay
          // put, and only an added agent must be admissible.
          if (tagsDecide) {
            if (!recipients.some((person) => person.pubkey === pubkey)) {
              keepProseCaret(
                (at) =>
                  insert(`@${name} `, { pubkey, name }, at, undefined, false),
                false,
              );
              return;
            }
            const others = named.filter((person) => person.pubkey !== pubkey);
            // Without another tag the toolbar's agents address the draft
            // again, so its only agent stays, and so does its tag.
            if (
              !others.length &&
              routed.length === 1 &&
              routed[0]?.pubkey === pubkey
            )
              return;
            if (
              !input.current?.replaceRecipients(
                recipients.filter((person) => person.pubkey !== pubkey),
              )
            )
              return;
            completion.invalidate();
            // Once no tag opens the text, the tags left would join the
            // toolbar's agents; set those aside, so the message still goes
            // to whoever was shown, less the removed agent.
            const now = valueRef.current;
            const stillNamed = now.recipients.filter(
              (person) => !referenced(person.pubkey),
            );
            if (
              stillNamed.length &&
              !soloAudience<MentionRecipient>(
                now.text,
                stillNamed,
                [],
                () => true,
              ).opensWithTag
            )
              setAside();
            else if (routed.some((person) => person.pubkey === pubkey)) {
              // The tags left still open the text, but the pill must lose
              // the agent too, or a word typed before them brings it back.
              if (routed.length > 1)
                choose(routed.filter((person) => person.pubkey !== pubkey));
              else if (stillNamed.length) setAside();
            }
            return;
          }
          if (!routed.some((person) => person.pubkey === pubkey)) {
            // An added agent replaces any the message can no longer reach,
            // which the menu cannot uncheck.
            const admitted = admits();
            const reachable = routed.filter(
              (person) => admitted(person.pubkey) && !referenced(person.pubkey),
            );
            if (reachable.length < 32) choose([...reachable, { pubkey, name }]);
          } else if (routed.length > 1)
            choose(routed.filter((person) => person.pubkey !== pubkey));
          // Tags still address the draft, so its last agent can go.
          else if (named.length) setAside();
        },
      }
    : undefined;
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
  }, [sentFiles, presented, editingDisabled, editing.target]);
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
  }, [scope, submission, editingDraft, session, recoveryKey, draftKey]);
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
  }, [editScope]);
  const {
    replaceRecipients,
    keepProseCaret,
    insert,
    resolvePendingMention,
    insertToolText,
    insertMention,
    insertMentions,
    replaceRecipientsIfEmpty,
    insertResource,
    replaceCompletion,
    pendingMentions,
  } = useComposerInsertion({
    session,
    channelId,
    workspace,
    permitted,
    solo,
    value,
    valueRef,
    admits,
    input,
    saveDraft,
    setError,
    editing,
    replacingRef,
    editingDisabled,
    gifPreview,
    outbox,
    emojiCatalog,
    completion,
  });
  const currentAdmission = () =>
    live.current &&
    permitted.current &&
    !sendAttempt.current?.signal.aborted &&
    (!ownSoloConversation ||
      session.channels.list().channels.find((item) => item.id === channelId)
        ?.channelType === "solo");
  // A new Solo chat is seeded with its default agent each time it is shown,
  // while its draft is empty and untagged; a saved chat seeds from its window
  // like every other composer. Once it has content, respect edits and
  // removals until the composer is shown again. Like the window's seed, the
  // tag is this composer's own prefill and isn't saved until the viewer edits
  // the draft, so showing the chat again tags the current default agent.
  const seedMention = defaultMention;
  // Alone with agents, the toolbar holds every agent of the viewer's latest
  // message instead, keys joined so the snapshot keeps its identity.
  const seekingAgents =
    routing && presented && !submission && !threadRootId && !routed.length;
  const subscribeAgents = useCallback(
    (listener: () => void) => {
      if (!seekingAgents) return noSubscription();
      const rows = session.channels.subscribeWindow?.(channelId, listener);
      const choices = session.agentChoices.subscribe(listener);
      return () => {
        rows?.();
        choices();
      };
    },
    [seekingAgents, session.channels, session.agentChoices, channelId],
  );
  const chosenAgent = useChosenAgent(scope);
  const lastAgents = useSyncExternalStore(subscribeAgents, () => {
    if (!seekingAgents || defaultMention) return undefined;
    const history = session.channels.window?.(channelId);
    // The history decides before any stand-in does.
    if (
      !replaced &&
      (history?.status === "idle" || history?.status === "loading")
    )
      return undefined;
    // Once the viewer set the remembered agents aside for tags, the history
    // is skipped. A reference is never a remembered agent.
    const admitted = mentionAdmission(
      session,
      channelId,
      agentChoices,
      mentionRoster,
    );
    return seedAgents(
      session,
      channelId,
      replaced ? [] : (history?.rows ?? []),
      (key) => admitted(key) && !referenced(key),
      session.agentChoices
        .snapshot()
        .selectable.some((choice) => choice.pubkey === chosenAgent)
        ? chosenAgent
        : undefined,
    ).join(",");
  });
  const seededAgents: readonly MentionRecipient[] = !routing
    ? []
    : defaultMention
      ? mentionAdmission(
          session,
          channelId,
          agentChoices,
          mentionRoster,
        )(defaultMention.pubkey)
        ? [defaultMention]
        : []
      : (lastAgents?.split(",") ?? []).flatMap(
          (key) =>
            pastedMentionRecipient(
              session,
              channelId,
              key,
              agentChoices,
              mentionRoster,
            ) ?? [],
        );
  const autoTagged = useRef<string | undefined>(undefined);
  // The draft key the viewer edited while this composer is shown, and the
  // draft as a plugin's default last prefilled it (see ComposerDefault).
  const viewerEdited = useRef<string | undefined>(undefined);
  const pluginTag = useRef<string | undefined>(undefined);
  // Whether that prefill came from the workspace's composerDefault, which
  // still owns it after the workspace clears the value.
  const workspaceTag = useRef(false);
  const seeding = useRef(false);
  const prefill = (apply: () => boolean) => {
    seeding.current = true;
    try {
      if (!apply()) return false;
    } finally {
      seeding.current = false;
    }
    automaticTag.current = JSON.stringify(valueRef.current);
    return true;
  };
  const seededRoute = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!presented) {
      autoTagged.current = undefined;
      viewerEdited.current = undefined;
      // Hidden untouched, the pill refills for the current default when shown.
      if (
        seededRoute.current === routedKey(routed) &&
        untouchedDraft(valueRef.current) &&
        !attachments.store.snapshot().length
      )
        setRouted([]);
      seededRoute.current = undefined;
    }
    if (
      !presented ||
      conflict ||
      sendPending ||
      completion.composing.current ||
      editing.target
    )
      return;
    // Alone with agents, the agent joins the toolbar, never the text. An empty
    // pill is always refilled, even after a send, so removed mentions fall back.
    if (routing) {
      if (routed.length || (named.length && replaced)) return;
      // A saved pick is restored whole, however discovery stands; the send
      // checks each agent and asks the viewer about any it can't reach.
      const chosen = readView<unknown>(scope, pillKey, null);
      // An empty pick: the viewer set the agents aside for the draft's tags.
      // Reopened, it stays aside while they remain; once they are gone, the
      // main agent stands in.
      if (Array.isArray(chosen) && !chosen.length) {
        if (!replaced) {
          setReplacedKey(draftKey);
          return;
        }
        writeView(scope, pillKey, null);
      }
      const kept = Array.isArray(chosen)
        ? chosen
            .filter(wellFormedRecipient)
            .map(({ pubkey, name }) => ({ pubkey, name }))
        : [];
      if (kept.length) {
        setRouted(kept);
        return;
      }
      if (seededAgents.length) {
        setRouted(seededAgents.map(({ pubkey, name }) => ({ pubkey, name })));
        seededRoute.current = routedKey(seededAgents);
      }
      return;
    }
    const automatic =
      automaticTag.current !== undefined &&
      automaticTag.current === JSON.stringify(valueRef.current);
    const tagged = valueRef.current.recipients;
    // An attachment is the viewer's content, as for the history seed.
    const attached = pluginSeeds && attachments.items.length > 0;
    // A workspace's untouched prefill is withdrawn once the workspace clears
    // its default, even where no plugin seeds the composer any longer.
    if (
      !pluginSeeds &&
      workspaceTag.current &&
      automatic &&
      pluginTag.current === automaticTag.current &&
      !attachments.items.length
    ) {
      workspaceTag.current = false;
      if (tagged.length && !prefill(() => replaceRecipients([]))) return;
      automaticTag.current = undefined;
      pluginTag.current = undefined;
      autoTagged.current = undefined;
      return;
    }
    // A plugin's untouched prefill follows its later answers while shown, and
    // is withdrawn when it no longer answers, so a later answer tags again.
    if (
      pluginSeeds &&
      automatic &&
      !attached &&
      pluginTag.current === automaticTag.current
    ) {
      if (!seedMention) {
        if (tagged.length && !prefill(() => replaceRecipients([]))) return;
        automaticTag.current = undefined;
        pluginTag.current = undefined;
        autoTagged.current = undefined;
        return;
      }
      const kept =
        tagged.length === 1 && tagged[0]?.pubkey === seedMention.pubkey;
      if (!kept && !prefill(() => replaceRecipients([seedMention]))) return;
      pluginTag.current = automaticTag.current;
      workspaceTag.current = !!workspaceDefaults;
      autoTagged.current = draftKey;
      return;
    }
    if (autoTagged.current === draftKey) return;
    // Shown again untouched, the prefill retags for the current default. A
    // saved draft is the viewer's, however it was addressed.
    if (automatic && attached) {
      autoTagged.current = draftKey;
      return;
    }
    if (automatic) {
      // Until the default can be tagged, as when its evidence is loading. A
      // plugin's default replaces a seed that tags anyone else as well.
      if (
        seedMention &&
        (((!pluginSeeds || tagged.length === 1) &&
          seedMention.pubkey === tagged[0]?.pubkey) ||
          prefill(() => replaceRecipients([seedMention])))
      ) {
        autoTagged.current = draftKey;
        if (pluginSeeds) {
          pluginTag.current = automaticTag.current;
          workspaceTag.current = !!workspaceDefaults;
        }
      }
      return;
    }
    // Required submissions can restore prose or receive a default after typing.
    // Other drafts keep their saved recipients, including an absent tag.
    const untouchedInitial =
      seededKey === draftKey &&
      typeof submission?.initialDraft === "string" &&
      draft === submission.initialDraft;
    // A plugin's default, like the history seed, tags only a draft that holds
    // nothing the viewer put in or edited since it was shown.
    if (
      value.recipients.length ||
      (draft.trim() && !untouchedInitial && !(submission && requireMention)) ||
      (pluginSeeds &&
        (viewerEdited.current === draftKey ||
          seedClosed.current ||
          !untouchedDraft(valueRef.current) ||
          attached))
    ) {
      autoTagged.current = draftKey;
      return;
    }
    if (seedMention && admits()(seedMention.pubkey)) {
      if (
        prefill(() =>
          insert(
            `@${seedMention.name} `,
            seedMention,
            { start: 0, end: 0, query: "" },
            undefined,
            false,
          ),
        )
      ) {
        if (pluginSeeds) {
          pluginTag.current = automaticTag.current;
          workspaceTag.current = !!workspaceDefaults;
        }
        input.current?.setSelectionRange(
          valueRef.current.text.length,
          valueRef.current.text.length,
        );
      }
    }
  });
  // The seed's message or the evidence classifying its agents may arrive
  // after mount (the window or thread page lands; mentioned profiles are
  // ensured on open; the library is idle until a chooser runs), and each send
  // changes the viewer's latest message. The seed then fills an empty
  // composer, or replaces its own earlier prefill, once per message and
  // showing (an edit of the user's settles it): a removed chip stays removed
  // until the composer is shown again, a newer message of the viewer's
  // lands, or a send here replaces the draft with the composer's own
  // follow-up. reset() replaces the editor without a change event, so
  // nothing persists; focus stays with its current owner, and the caret
  // follows the prefill.
  useEffect(() => {
    if (!presented) {
      seedApplied.current = undefined;
      seedClosed.current = false;
      return;
    }
    if (conflict || editing.target || completion.composing.current) return;
    // Content the user put in, unlike this effect's own prefill, closes the
    // seed until the composer is shown again, even once it is cleared.
    const automatic =
      automaticTag.current !== undefined &&
      automaticTag.current === JSON.stringify(valueRef.current);
    // Alone with agents, the toolbar holds them, never the text: a prefill
    // made before that was known is withdrawn.
    if (routing) {
      if (automatic && valueRef.current.recipients.length) {
        const empty = mentionDraft("");
        valueRef.current = empty;
        updateDraft(empty);
        input.current?.reset(empty);
        automaticTag.current = undefined;
      }
      return;
    }
    if (!untouchedDraft(valueRef.current) && !automatic) {
      seedClosed.current = true;
      return;
    }
    if (
      seedClosed.current ||
      !seedSource ||
      submission ||
      sendPending ||
      accepted ||
      attachments.items.length
    )
      return;
    const key = seedKey(seedSource);
    if (seedApplied.current === key) return;
    if (!rememberAgentsPreference()) {
      // Opting out changes future prefills, not the current draft.
      seedApplied.current = key;
      return;
    }
    // Partial agent evidence may name a subset of the agents: that seed shows
    // now and is replaced as names resolve, final once the evidence settles.
    // An empty seed waits for settled evidence before ending a prefilled
    // chain; settled, it ends one whether the message tagged people or no one.
    const seed = seedMentions(session, seedSource);
    const settled = seedEvidenceSettled(session, seedSource);
    if (settled) seedApplied.current = key;
    if (!seed.recipients.length && !settled) return;
    if (JSON.stringify(seed) === JSON.stringify(valueRef.current)) return;
    valueRef.current = seed;
    updateDraft(seed);
    input.current?.reset(seed);
    automaticTag.current = seed.recipients.length
      ? JSON.stringify(seed)
      : undefined;
    // reset() leaves the caret at the start. Put it after the prefill even
    // while unfocused: a retained editor keeps its caret when focused later.
    input.current?.setSelectionRange(seed.text.length, seed.text.length);
  });
  // Alone in a Solo chat, a send addresses agents; with people it is a conversation.
  const needsRecipient = (requireMention || solo) && !withPeople;
  const recipientHint = routing
    ? "Choose an agent to send"
    : submission
      ? "Tag an agent to send"
      : "Tag a person or agent to send";
  // A pending mention may yet become the recipient; sending waits for it.
  const untagged =
    needsRecipient &&
    !editing.target &&
    !addressed.length &&
    !value.pending?.length;
  async function prepareRecipients(
    explicit: readonly string[],
    fromPill = false,
  ) {
    const channel = await session.channelWrites.refreshMembership(channelId);
    if (!currentAdmission())
      throw new Error("The session changed. Review its channel and retry.");
    // The pill stands in only while the chat is the viewer and agents; a
    // person who joined since needs the agents tagged by name.
    if (
      fromPill &&
      !soloAgentsOnly(
        channel.members,
        session.viewer,
        knownAgentPubkeys(
          session.profiles.snapshot(),
          session.agentChoices.snapshot(),
        ),
      )
    )
      throw new Error("Someone joined this chat. Tag an agent to send.");
    let references: readonly string[] = [];
    if (explicit.some((key) => !channel.members?.includes(key))) {
      // Only your agents join. Anyone else outside the chat is a reference,
      // as in a DM; only a complete agent read can tell a name is not yours.
      await session.agentChoices.refresh();
      if (!currentAdmission())
        throw new Error("The session changed. Review its channel and retry.");
      const agents = session.agentChoices.snapshot();
      references = explicit.filter(
        (key) =>
          !channel.members?.includes(key) &&
          outsideMentionReferences(channel, agents.identities, key),
      );
      if (references.length && !agents.complete)
        throw new Error("Could not load your agents. Retry.");
    }
    const recipients = explicit.filter((key) => !references.includes(key));
    // Membership may have changed since the render's check: a reference that
    // joined in the meantime notifies too, so check the cap again here,
    // before anyone is added or the message queues.
    if (recipients.length > 32) throw new Error("Choose at most 32 recipients");
    if (!recipients.length) {
      // An untagged send relies on a person being present; confirm it against
      // the fresh roster and agent inventory, not the rendered snapshot.
      await session.agentChoices.refresh();
      if (!currentAdmission())
        throw new Error("The session changed. Review its channel and retry.");
      const profiles = session.profiles.snapshot();
      if (
        !soloHasPeople(
          channel.members,
          session.viewer,
          profiles,
          knownAgentPubkeys(profiles, session.agentChoices.snapshot()),
        )
      )
        throw new Error("Tag an agent to send.");
    }
    const missing = recipients.filter((key) => !channel.members?.includes(key));
    if (missing.length) {
      if (
        missing.some(
          (key) =>
            !session.agentChoices
              .snapshot()
              .selectable.some((agent) => agent.pubkey === key),
        )
      )
        throw new Error(
          "Tag a person already in this chat or one of your available agents.",
        );
      await session.channelWrites.addAgents(
        channelId,
        missing,
        currentAdmission,
      );
      if (!currentAdmission())
        throw new Error("The session changed. Review its channel and retry.");
    }
    return { recipients, references };
  }
  function send(human = false, at?: number) {
    return composerSend(
      {
        session,
        extensions,
        scope,
        channelId,
        channelName,
        onSend,
        onCommand,
        onOpenLink,
        threadRootId,
        sourceRootId,
        replyParentId,
        mediaTargetUrl,
        mediaTimeSeconds,
        clearMediaTime,
        submission,
        soloConversation,
        ownSoloConversation,
        ownerProvenance,
        channels,
        disabled,
        sendHeld,
        setSending,
        sendAttempt,
        threadKey,
        draftKey,
        setAdmitting,
        admission,
        live,
        permitted,
        fixedDm,
        host,
        pluginDefault,
        threadSeed,
        recoveryKey,
        sendPending,
        accepted,
        setAccepted,
        revision,
        diagnose,
        conflict,
        reportConflict,
        seedsFromWindow,
        windowSeed,
        seedKey,
        value,
        updateDraft,
        seedApplied,
        seedClosed,
        automaticTag,
        chatCards,
        gifs,
        draft,
        forwarded,
        valueRef,
        presentedRef,
        stickyPicks,
        setPicks,
        committedPicks,
        reusePicks,
        pendingPickRead,
        picksRevision,
        pickReadFailed,
        pendingPickSaves,
        awaitingPickCommit,
        setRouted,
        setReplacedKey,
        resolvedPicks,
        agents,
        sessionTargets,
        sendRecipients,
        compactingNow,
        caret,
        input,
        linkSharing,
        bringing,
        outside,
        oldAgents,
        flushDraft,
        saveDraft,
        setError,
        setFailedSend,
        focusRestoredDraft,
        beforeEdit,
        restoreBeforeEdit,
        editing,
        setReplacing,
        replacingRef,
        editableRows,
        routing,
        referenced,
        keepPick,
        editDisabled,
        attachments,
        scheduledFiles,
        sentFiles,
        composerView,
        layerAddress,
        notify,
        voice,
        outbox,
        completion,
        reconcileDraft,
        finishDraft,
        requestDeletion,
        resolvePendingMention,
        autoTagged,
        viewerEdited,
        needsRecipient,
        recipientHint,
        prepareRecipients,
      },
      human,
      at,
    );
  }
  const isEmptyForShortcuts = () =>
    !editingDisabled &&
    !editDisabled &&
    !submission &&
    !editing.target &&
    ((valueRef.current.text === "" &&
      !valueRef.current.recipients.length &&
      composerMarkdown(valueRef.current) === "") ||
      automaticTag.current === JSON.stringify(valueRef.current)) &&
    !valueRef.current.chatCards?.length &&
    !valueRef.current.forward &&
    !valueRef.current.gifs?.length &&
    !attachments.items.length;
  // A scheduled message being edited changes its time from the banner.
  const retimeable = replacing && fullSession(session)?.scheduledSends;
  // Forum posts, forwards, edits and a Solo chat not yet started are not
  // scheduled.
  const schedulingSession =
    !editing.target &&
    !replacing &&
    !submission &&
    !value.forward &&
    channels().find((channel) => channel.id === channelId)?.channelType !==
      "forum"
      ? fullSession(session)
      : undefined;
  const [settledLinks, settleLinks] = useSettledLinks(
    editing.target ? undefined : draft,
  );
  const linked = !!extensions?.linkPreviews && !!settledLinks;
  const [linksDrawn, setLinksDrawn] = useState(false);
  // The attachments section animates out over 150 ms; the form's gap and
  // padding (data-attachments) collapse when it has, not when the list empties.
  // Blank link cards alone keep the section mounted but hidden, which needs no
  // exit. An edit unmounts the section at once, so no exit completes during one.
  const hasAttachments = sentFiles.length > 0 || (!replacing && !!gifs?.length);
  const railMounted = hasAttachments || linked;
  const railDrawn = hasAttachments || (linked && linksDrawn);
  const [attachmentsExiting, setAttachmentsExiting] = useState(false);
  const [railWasDrawn, setRailWasDrawn] = useState(railDrawn);
  if (railWasDrawn !== railDrawn) {
    setRailWasDrawn(railDrawn);
    setAttachmentsExiting(!railMounted);
  }
  if (attachmentsExiting && (editing.target || railMounted))
    setAttachmentsExiting(false);
  // Keystrokes re-render the composer; stable commands let contributed tools
  // and accessories skip those renders while still calling the latest code.
  const toolCommands = useLatestCallbacks({
    insertText: insertToolText,
    insertMention,
    insertMentions,
    replaceRecipients,
    replaceRecipientsIfEmpty,
    insertResource,
    focus: () => input.current?.focus(),
  });
  const voiceCommands = useLatestCallbacks({ capture: voice.begin });
  const queuedCommands = useLatestCallbacks({ onEdit: startQueuedEdit });
  const leadingCommands = useLatestCallbacks({
    removeAddressed: (pubkey: string) => {
      const person = addressed.find((item) => item.pubkey === pubkey);
      if (!person) return;
      audience?.toggle(person);
      // The removed avatar took focus with it; typing resumes in the draft.
      input.current?.focus();
    },
    removeRecipient: (pubkey: string) => {
      input.current?.removeRecipient(pubkey);
    },
    attach: (files: File[]) => {
      const ids = attachFiles(files);
      if (ids?.length)
        pickerFocus.current = { ids, owner: document.activeElement };
    },
  });
  // Each keystroke projects new arrays; equal ones keep mention consumers still.
  const selectedRecipients = useEqualList(
    value.recipients,
    (a, b) => a.pubkey === b.pubkey && a.name === b.name,
  );
  const addressedAgents = useEqualList(addressedKeys, Object.is);
  // Availability is read during render, so it stays a prop that changes with
  // the host's panels; dispatch goes through the latest handler.
  const accessoryCommands = useLatestCallbacks({
    open: (target: string) => onOpenLink?.(target) ?? false,
  });
  const context = (
    <div className={styles.composerContext}>
      {!cached && !submission && (
        <TypingIndicator
          audience="humans"
          presented={presented}
          session={session}
          channelId={channelId}
          threadRootId={threadRootId}
        />
      )}
      {host && extensions?.accessories && (
        <ComposerAccessories
          registry={extensions.accessories}
          session={host}
          scope={scope}
          channelId={channelId}
          threadRootId={threadRootId}
          canOpen={canOpenLink ?? cannotOpen}
          open={accessoryCommands.open}
          onFocusedRemoval={toolCommands.focus}
        />
      )}
    </div>
  );
  // Several agents show as avatars that remove on hover, ahead of the
  // toolbar's agent menu; one stays, since a message always goes to someone.
  const severalAddressed = routing && addressed.length > 1;
  const stableAddressed = useEqualList(
    addressed,
    (a, b) => a.pubkey === b.pubkey && a.name === b.name,
  );
  const stableNamedPubkeys = useEqualList(
    named.map((person) => person.pubkey),
    (a, b) => a === b,
  );
  const attachDisabled = editingDisabled || !!editing.target || replyHeld;
  const renderLeadingTools = useCallback(
    (tools: ReactNode) => (
      <>
        <div
          className={styles.composerLeadingTools}
          data-recipients={
            (routing ? severalAddressed : !!selectedRecipients.length) ||
            undefined
          }
        >
          {severalAddressed && (
            <RecipientAvatars
              session={session}
              recipients={stableAddressed}
              mentions={stableNamedPubkeys}
              disabled={editingDisabled}
              remove={leadingCommands.removeAddressed}
            />
          )}
          {tools}
          {!routing && !!selectedRecipients.length && (
            <RecipientAvatars
              session={session}
              recipients={selectedRecipients}
              mentions
              disabled={editingDisabled}
              remove={leadingCommands.removeRecipient}
            />
          )}
        </div>
        {canAttach && (
          <>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-label="Choose attachments"
              onChange={(event) => {
                leadingCommands.attach(
                  Array.from(event.currentTarget.files ?? []),
                );
                event.currentTarget.value = "";
              }}
            />
            <IconButton
              hint="familiar"
              size="sm"
              type="button"
              aria-label="Attach files"
              title="Attach files"
              disabled={attachDisabled}
              onClick={() => picker.current?.click()}
              icon={<PaperclipIcon size={16} />}
            />
          </>
        )}
      </>
    ),
    [
      routing,
      severalAddressed,
      selectedRecipients,
      session,
      stableAddressed,
      stableNamedPubkeys,
      editingDisabled,
      leadingCommands,
      canAttach,
      attachDisabled,
    ],
  );
  const disclosure =
    !editing.target && forwarded.disclosure ? (
      <ForwardDisclosure
        audience={
          forwardAudience ??
          (channelType === "dm" || channelType === "solo" || solo
            ? "The recipients"
            : `Everyone in #${channelName}`)
        }
      />
    ) : null;
  if (readingOnly)
    return (
      <>
        {context}
        <ComposerDockSlot dockRef={composerView ? dockRef : undefined}>
          {active && <ComposerRecoveryNotice recovery={session.recovery} />}
          <footer className={styles.composer} data-composer-surface="">
            This relay connection supports reading only.
          </footer>
        </ComposerDockSlot>
      </>
    );
  return renderComposerView({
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
  });
}
