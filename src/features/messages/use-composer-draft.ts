import {
  pageComposerDefault,
  usePluginComposerDefault,
} from "./composer-default";
import { useComposerForward } from "./ComposerForward";
import { draftEditorId, traceDraft } from "../../shared/draft-diagnostics";

import { restoreChatLinks } from "./composer-chat-cards";

import { useConversationPresentation } from "../conversation/ConversationPresentation";

import { useComposerWrites } from "./composer-writes";

import { threadDraftKey } from "./reply-target";

import { DraftMentionRoster } from "./draft-mention-roster";
import { FixedDirectMessage, mentionAdmission } from "./mention-admission";

import type { ChannelMessage } from "../relay/contracts";
import { useListedChannel } from "../relay/listed-channel";

import {
  latestOwnMessage,
  seedEvidenceSettled,
  seedMentions,
} from "./remembered-mentions";

import { useSoloMembers } from "../solo/people";

import { useBackgroundSendPending } from "./background-upload";

import {
  useContext,
  useEffect,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
  useSyncExternalStore,
} from "react";
import { fullSession } from "./composer-session";

import {
  conflictDraftKey,
  draftRetirementCursor,
  draftWasRetired,
  parseDraftView,
  readView,
  viewRevision,
  viewScopePurgeToken,
} from "../../shared/view-state";

import {
  legacyFollowupDraft,
  mentionDraft,
  type MentionDraft,
  type MentionRecipient,
} from "./mention-draft";
import { useShowingDraft } from "./draft-places";

import { AgentsContext } from "../agents/react";

import type { MentionPicks } from "../relay/messages";

import { useReplyHold } from "./reply-hold";

import type { OwnedComposerProps } from "./MessageComposer.types";
import { flushPendingDraft } from "./composer-draft-saves";
import { noChannels, untouchedDraft, noSubscription } from "./composer-helpers";
import { recoveryFor } from "./composer-send-recovery";

import { useComposerPicks } from "./use-composer-picks";

/** The draft and where it comes from: the conversation's state, admission
 * and recipients, the saved draft with its conflicts and recovery, the Solo
 * picks, and the seeds a fresh composer starts from. */
export function useComposerDraft({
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
}: {
  heldSlot: OwnedComposerProps["heldSlot"];
  workspaceDefault: OwnedComposerProps["workspaceDefault"];
  session: OwnedComposerProps["session"];
  extensions: OwnedComposerProps["extensions"];
  scope: OwnedComposerProps["scope"];
  channelId: OwnedComposerProps["channelId"];
  threadRootId: OwnedComposerProps["threadRootId"];
  sourceRootId: OwnedComposerProps["sourceRootId"];
  historySeed: OwnedComposerProps["threadSeed"];
  replyParentId: OwnedComposerProps["replyParentId"];
  mediaTargetUrl: OwnedComposerProps["mediaTargetUrl"];
  requestedDisabled: NonNullable<OwnedComposerProps["disabled"]>;
  submission: OwnedComposerProps["submission"];
  soloConversation: OwnedComposerProps["soloConversation"];
  ownSoloConversation: NonNullable<OwnedComposerProps["ownSoloConversation"]>;
  pageDefaultMention: OwnedComposerProps["defaultMention"];
  shown: NonNullable<OwnedComposerProps["shown"]>;
  inviteAgents: NonNullable<OwnedComposerProps["inviteAgents"]>;
}) {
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
  return {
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
  };
}
