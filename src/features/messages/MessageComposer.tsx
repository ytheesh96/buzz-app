import { ForwardDisclosure } from "./ForwardDisclosure";

import { useChatLinkSharing } from "./useChatLinkSharing";

import { restoreChatLinks } from "./composer-chat-cards";

import { TypingPresentation } from "../conversation/typing-presentation";

import { TypingIndicator } from "./TypingIndicator";

import { threadDraftKey } from "./reply-target";

import { useMessageEditScope } from "./MessageEditScope";

import { DraftMentionRoster } from "./draft-mention-roster";
import {
  outsideMentionReferences,
  pickedAgents,
  mentionChannel,
} from "./mention-admission";

import { useMessageEdit } from "./useMessageEdit";

import { useListedChannel } from "../relay/listed-channel";

import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useBringAgents } from "./useBringAgents";
import { useOutsideMentions } from "./useOutsideMentions";

import { ComposerRecoveryNotice } from "./ComposerRecoveryNotice";
import { useOldAgentMentions } from "./useOldAgentMentions";
import { useKnownAgentPubkeys } from "../agents/use-known";

import { useSendWithModEnterPreference } from "./send-key-preference";
import { useEditWithUpArrowPreference } from "./edit-key-preference";

import { soloAudience } from "../solo/recipients";

import { useAgentChoices } from "../agents/use-choices";
import { soloRoster } from "../solo/people";
import { PaperclipIcon } from "../../shared/design-system/icons/index";

import { useSettledLinks } from "./ComposerLinkPreviews";

import {
  useEffect,
  useCallback,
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
  draftRetirementCursor,
  writeView,
  viewRevision,
  viewScopePurgeToken,
  replaceViewRevision,
  retireViewDraft,
  subscribeView,
} from "../../shared/view-state";
import styles from "./Messages.module.css";
import { messageViewKey } from "./view-key";

import {
  hostComposerProvenance,
  type MentionDraft,
  type MentionRecipient,
} from "./mention-draft";

import { ComposerAccessories } from "../conversation/ComposerAccessories";

import { useMarkdownAsTypedPreference } from "./markdown-input-preference";
import { useSessionState } from "../agents/react";

import { composerMarkdown } from "./composer-markdown";
import type {
  ComposerInputElement,
  ComposerLinkEdit,
  ComposerFormat,
} from "./composer-dom";
import { TargetOpenerProvider } from "../conversation/opener";

import {
  carryHeldDraft,
  endRelease,
  StillHeld,
  useReplyHold,
} from "./reply-hold";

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
import { cannotOpen } from "./composer-helpers";
import type { AcceptedDraft } from "./composer-send-recovery";
import { useLatestCallbacks, useEqualList } from "./composer-hooks";
import { RecipientAvatars } from "./RecipientAvatars";
import { ComposerDockSlot } from "./ComposerDockSlot";

import { useComposerFocus } from "./use-composer-focus";
import { useComposerInsertion } from "./use-composer-insertion";
import { renderComposerView } from "./composer-view";
import { composerSend } from "./composer-send";
import { useComposerDraft } from "./use-composer-draft";
import { useComposerSeeding } from "./use-composer-seeding";
import { useComposerEditStart } from "./use-composer-edit-start";
import { useComposerRecovery } from "./use-composer-recovery";
import { useComposerTools } from "./use-composer-tools";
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
  const {
    valueRef,
    routed,
    sessionTargets,
    agents,
    sessionPlace,
    disabled,
    replyHeld,
    permitted,
    value,
    sending,
    admitting,
    active,
    flushConflict,
    conflictDraft,
    presented,
    recoveryKey,
    updateDraft,
    unsavedDraft,
    draftKey,
    unsavedPicks,
    dirty,
    edited,
    conflict,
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
    draft,
    solo,
    withPeople,
    agentsOnly,
    mentionRoster,
    recipients,
    setReplacedKey,
    setRouted,
    admits,
    listed,
    cached,
    host,
    inputId,
    sendHeld,
    diagnosticEditor,
    setAccepted,
    stickyPicks,
    setPicks,
    sendAttempt,
    live,
    defaultMention,
    replaced,
    agentChoices,
    automaticTag,
    sendPending,
    pluginSeeds,
    workspaceDefaults,
    seededKey,
    seedClosed,
    seedApplied,
    seedSource,
    seedKey,
    channels,
    setSending,
    threadKey,
    setAdmitting,
    admission,
    fixedDm,
    pluginDefault,
    threadSeed,
    seedsFromWindow,
    windowSeed,
    chatCards,
    gifs,
    forwarded,
    presentedRef,
    committedPicks,
    reusePicks,
    pendingPickRead,
    picksRevision,
    pickReadFailed,
    pendingPickSaves,
    awaitingPickCommit,
    resolvedPicks,
    channelType,
    readingOnly,
    forwardDisclosureId,
    currentRoster,
    startsThread,
    storageFailed,
    editorDraft,
    picksSnapshot,
    pickReadPending,
    picks,
    picksLoaded,
    changePicks,
    refreshPicks,
    pickStorageFailed,
  } = useComposerDraft({
    heldSlot,
    workspaceDefault,
    session,
    extensions,
    scope,
    channelId,
    threadRootId,
    sourceRootId,
    historySeed,
    replyParentId,
    mediaTargetUrl,
    requestedDisabled,
    submission,
    soloConversation,
    ownSoloConversation,
    pageDefaultMention,
    shown,
    inviteAgents,
  });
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
  }, [cancelDraftSave, flushConflict, conflictDraft]);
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
  const {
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
  } = useComposerTools({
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
  });
  const { reconcileDraft, finishDraft, requestDeletion, resolveDraft } =
    useComposerRecovery({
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
    });
  const { startQueuedEdit, startEdit } = useComposerEditStart({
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
  });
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
  const {
    seededRoute,
    autoTagged,
    viewerEdited,
    needsRecipient,
    recipientHint,
    prepareRecipients,
    seeding,
    untagged,
  } = useComposerSeeding({
    session,
    scope,
    channelId,
    threadRootId,
    submission,
    requireMention,
    valueRef,
    routed,
    value,
    presented,
    updateDraft,
    draftKey,
    conflict,
    accepted,
    draft,
    solo,
    withPeople,
    mentionRoster,
    setReplacedKey,
    setRouted,
    admits,
    defaultMention,
    replaced,
    agentChoices,
    automaticTag,
    sendPending,
    pluginSeeds,
    workspaceDefaults,
    seededKey,
    seedClosed,
    seedApplied,
    seedSource,
    seedKey,
    input,
    editing,
    routing,
    referenced,
    named,
    addressed,
    pillKey,
    attachments,
    completion,
    replaceRecipients,
    insert,
    currentAdmission,
  });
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
      picker,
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
