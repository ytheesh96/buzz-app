import type { usePluginComposerDefault } from "./composer-default";
import type { useComposerForward } from "./ComposerForward";
import type { traceDraft } from "../../shared/draft-diagnostics";

import type { useChatLinkSharing } from "./useChatLinkSharing";

import { chatLinkIds } from "./chat-cards";

import type { useComposerScope } from "./composer-overlay";

import { layerInView } from "./view-layer";
import { retireReplyTarget } from "./reply-target";

import type { useMessageDeletion } from "./MessageManagement";
import type { useToastNotification } from "../../shared/design-system/ui/Toast";

import {
  allowsOutsideMentions,
  directMessageAddsAgents,
  pickedAgents,
} from "./mention-admission";

import type { useMessageEdit } from "./useMessageEdit";

import type { ChannelMessage } from "../relay/contracts";

import type { useBringAgents } from "./useBringAgents";
import type { useOutsideMentions } from "./useOutsideMentions";

import type { useOldAgentMentions } from "./useOldAgentMentions";

import { knownAgentPubkeys } from "../agents/known";
import {
  type latestOwnMessage,
  rememberedMentions,
} from "./remembered-mentions";

import { agentUnavailable } from "../agents/choices";

import { soloHasPeople } from "../solo/people";

import type { useVoiceCapture } from "./useVoiceCapture";

import { attachmentDraft, type useAttachmentDraft } from "./attachment-draft";
import {
  sendInBackground,
  type useBackgroundSendPending,
} from "./background-upload";

import type { UploadedAttachment } from "../relay/attachments";

import { fullSession, type ComposerSession } from "./composer-session";
import { sendWithOwnerMentions } from "../relay/owner-mentions";
import {
  draftTokens,
  messageTokenTags,
  signMessageTokens,
} from "./message-tokens";
import type { RelaySession } from "../relay/session";
import {
  draftRetirementCursor,
  viewRevision,
  replaceView,
} from "../../shared/view-state";

import {
  mentionDraft,
  type MentionDraft,
  type MentionRecipient,
} from "./mention-draft";

import type { DraftPicks } from "./ComposerModels";
import type { MentionPicks } from "../relay/messages";

import type { useCompletionEditor } from "../conversation/useCompletionEditor";

import { mediaTimeReply } from "./media-timecode";

import { composerMarkdown } from "./composer-markdown";
import type { ComposerInputElement } from "./composer-dom";

import { channelText } from "../channels/channel-icon";
import { followUpBehaviorPreference } from "./follow-up-preference";
import { followUpQueue } from "./follow-up-queue";
import { followUpMessage } from "./follow-up-message";
import { heldBySendGate } from "./outgoing-message";

import { requestScheduledEdit, sendTimePhrase } from "./ScheduleSend";

import { ScheduleUnconfirmed } from "../relay/scheduled-sends";
import type { OwnedComposerProps } from "./MessageComposer.types";
import {
  flushPendingDraft,
  type DraftSaveResult,
} from "./composer-draft-saves";
import {
  type PendingRefusal,
  pendingRefusals,
  sameAttachmentSelection,
  conversationLink,
} from "./composer-helpers";
import {
  recoveryFor,
  type AcceptedDraft,
  notifyRecovered,
} from "./composer-send-recovery";

import type { useComposerPicks } from "./use-composer-picks";

import type { useComposerInsertion } from "./use-composer-insertion";

import type { RefObject, Dispatch, SetStateAction } from "react";
import type { Agents } from "../agents/types";
import type { OpenLayer, PanelLayer, PanelLayerContent } from "./view-layer";
import type { Outbox } from "../relay/outbox";

/** Sending the draft: the checks and prompts that gate it, the recipients and
 * attachments it carries, and the publish, schedule, edit and forward paths.
 * `Composer`'s `send` passes the values it reads from the render. */
import type { useComposerSeeding } from "./use-composer-seeding";
export type ComposerSendInputs = {
  session: OwnedComposerProps["session"];
  extensions: OwnedComposerProps["extensions"];
  scope: OwnedComposerProps["scope"];
  channelId: OwnedComposerProps["channelId"];
  channelName: OwnedComposerProps["channelName"];
  onSend: OwnedComposerProps["onSend"];
  onCommand: OwnedComposerProps["onCommand"];
  onOpenLink: OwnedComposerProps["onOpenLink"];
  threadRootId: OwnedComposerProps["threadRootId"];
  sourceRootId: OwnedComposerProps["sourceRootId"];
  replyParentId: OwnedComposerProps["replyParentId"];
  mediaTargetUrl: OwnedComposerProps["mediaTargetUrl"];
  mediaTimeSeconds: OwnedComposerProps["mediaTimeSeconds"];
  clearMediaTime: OwnedComposerProps["clearMediaTime"];
  submission: OwnedComposerProps["submission"];
  soloConversation: OwnedComposerProps["soloConversation"];
  ownSoloConversation: NonNullable<OwnedComposerProps["ownSoloConversation"]>;
  ownerProvenance: OwnedComposerProps["ownerProvenance"];
  channels: () => ReturnType<ComposerSession["channels"]["list"]>["channels"];
  disabled: boolean;
  sendHeld: RefObject<boolean>;
  setSending: Dispatch<SetStateAction<boolean>>;
  sendAttempt: RefObject<AbortController | null>;
  threadKey: string | undefined;
  draftKey: string;
  setAdmitting: Dispatch<SetStateAction<boolean>>;
  admission: RefObject<boolean>;
  live: RefObject<boolean>;
  permitted: RefObject<boolean>;
  fixedDm: string | undefined;
  host: ReturnType<typeof fullSession>;
  pluginDefault: ReturnType<typeof usePluginComposerDefault>;
  threadSeed: OwnedComposerProps["threadSeed"];
  recoveryKey: string;
  sendPending: ReturnType<typeof useBackgroundSendPending>;
  accepted: AcceptedDraft | undefined;
  setAccepted: Dispatch<SetStateAction<AcceptedDraft | undefined>>;
  revision: RefObject<string | null | undefined>;
  diagnose: (
    operation: Parameters<typeof traceDraft>[2],
    expected: string | null | undefined,
    current: string | null | undefined,
    next?: string,
  ) => void;
  conflict: boolean;
  reportConflict: (draft?: MentionDraft) => void;
  seedsFromWindow: boolean;
  windowSeed: () => ReturnType<typeof latestOwnMessage> | undefined;
  seedKey: (source: Pick<ChannelMessage, "id">) => string;
  value: MentionDraft;
  updateDraft: Dispatch<SetStateAction<MentionDraft>>;
  seedApplied: RefObject<string | undefined>;
  seedClosed: RefObject<boolean>;
  automaticTag: RefObject<string | undefined>;
  chatCards: readonly string[] | undefined;
  gifs: readonly string[] | undefined;
  draft: string;
  forwarded: ReturnType<typeof useComposerForward>;
  valueRef: RefObject<MentionDraft>;
  presentedRef: RefObject<boolean>;
  stickyPicks: ReturnType<typeof useComposerPicks>["stickyPicks"];
  setPicks: ReturnType<typeof useComposerPicks>["setPicks"];
  committedPicks: ReturnType<typeof useComposerPicks>["committedPicks"];
  reusePicks: ReturnType<typeof useComposerPicks>["reusePicks"];
  pendingPickRead: ReturnType<typeof useComposerPicks>["pendingPickRead"];
  picksRevision: ReturnType<typeof useComposerPicks>["picksRevision"];
  pickReadFailed: ReturnType<typeof useComposerPicks>["pickReadFailed"];
  pendingPickSaves: ReturnType<typeof useComposerPicks>["pendingPickSaves"];
  awaitingPickCommit: ReturnType<typeof useComposerPicks>["awaitingPickCommit"];
  setRouted: Dispatch<
    SetStateAction<
      readonly Readonly<{
        pubkey: string;
        name: string;
        explicit?: true;
        agent?: true;
      }>[]
    >
  >;
  setReplacedKey: Dispatch<SetStateAction<string | undefined>>;
  resolvedPicks: RefObject<
    | {
        source: { picks: DraftPicks; revision: string | null | undefined };
        pubkeys: readonly string[];
        value: MentionPicks | null;
        error: string | undefined;
      }
    | undefined
  >;
  agents: Agents | undefined;
  sessionTargets: (pubkeys: readonly string[]) => readonly string[];
  sendRecipients: () => readonly Readonly<{
    pubkey: string;
    name: string;
    explicit?: true;
    agent?: true;
  }>[];
  compactingNow: (recipients?: string[]) => boolean;
  caret: RefObject<number | undefined>;
  input: RefObject<ComposerInputElement | null>;
  linkSharing: ReturnType<typeof useChatLinkSharing>;
  bringing: ReturnType<typeof useBringAgents>;
  outside: ReturnType<typeof useOutsideMentions>;
  oldAgents: ReturnType<typeof useOldAgentMentions>;
  flushDraft: () => DraftSaveResult | undefined;
  saveDraft: (
    next: MentionDraft,
    source?: "action" | "editor" | "prefill",
  ) => void;
  setError: Dispatch<SetStateAction<string | undefined>>;
  setFailedSend: Dispatch<SetStateAction<string | undefined>>;
  focusRestoredDraft: RefObject<boolean>;
  beforeEdit: RefObject<{ value: MentionDraft; restore(): void } | undefined>;
  restoreBeforeEdit: () => void;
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
  editableRows: () => readonly ChannelMessage[];
  routing: boolean;
  referenced: (pubkey: string) => boolean;
  keepPick: (people: readonly MentionRecipient[] | null) => void;
  editDisabled: boolean;
  attachments: ReturnType<typeof useAttachmentDraft>;
  scheduledFiles: ReturnType<typeof useAttachmentDraft>;
  sentFiles: ReturnType<typeof useAttachmentDraft>["items"];
  composerView: ReturnType<typeof useComposerScope>;
  layerAddress:
    | Readonly<{
        open: OpenLayer | undefined;
        show(layer: OpenLayer): void;
        dismiss(layer: OpenLayer): void;
        renderPanel(layer: PanelLayer): PanelLayerContent | undefined;
      }>
    | undefined;
  notify: ReturnType<typeof useToastNotification>;
  voice: ReturnType<typeof useVoiceCapture>;
  outbox:
    | Outbox
    | Pick<Outbox, "snapshot" | "subscribe" | "supports" | "retry">
    | undefined;
  completion: ReturnType<typeof useCompletionEditor>;
  reconcileDraft: (
    restored?: MentionDraft,
    recoveredPicks?: DraftPicks,
    deletedRevision?: string,
    hidden?: boolean,
  ) => void;
  finishDraft: (pending: AcceptedDraft) => void;
  requestDeletion: ReturnType<typeof useMessageDeletion>;
  resolvePendingMention: ReturnType<
    typeof useComposerInsertion
  >["resolvePendingMention"];
  autoTagged: RefObject<string | undefined>;
  viewerEdited: RefObject<string | undefined>;
  needsRecipient: boolean;
  recipientHint: ReturnType<typeof useComposerSeeding>["recipientHint"];
  prepareRecipients: (
    explicit: readonly string[],
    fromPill?: boolean,
  ) => Promise<{ recipients: string[]; references: readonly string[] }>;
};

export async function composerSend(
  inputs: ComposerSendInputs,
  human = false,
  at?: number,
) {
  const {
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
  } = inputs;
  const replaced = replacingRef.current;
  if (replaced) at = replaced.at;
  if (
    !permitted.current ||
    sendHeld.current ||
    voice.isCapturing() ||
    forwarded.blocked
  )
    return;
  if (editing.target) {
    if (editDisabled || editing.locked) return;
    if ("saveDraft" in editing.target) {
      editing.save(composerMarkdown(valueRef.current), undefined);
      return;
    }
    if (!valueRef.current.text.trim() && !valueRef.current.chatCards?.length) {
      if (editing.target.attachments.length) {
        setError(
          "Keep attachment links unchanged. To remove this message, use Delete message.",
        );
        return;
      }
      if (requestDeletion && session.outbox?.supports(5)) {
        const checkpoint = beforeEdit.current;
        requestDeletion(editing.target, (focus) => {
          if (beforeEdit.current !== checkpoint) return;
          editing.close();
          focusRestoredDraft.current = focus;
        });
      }
      return;
    }
    editing.save(
      composerMarkdown(valueRef.current),
      editableRows().find((row) => row.id === editing.target?.id),
    );
    return;
  }
  if (
    disabled ||
    compactingNow() ||
    accepted ||
    conflict ||
    admission.current ||
    submission?.disabled ||
    (!submission && (input.current?.readOnly || input.current?.disabled)) ||
    (replaced ? scheduledFiles : attachments).blocked ||
    sendPending ||
    sendAttempt.current ||
    !outbox
  )
    return;
  if (valueRef.current.pending?.length) {
    // Enter straight after Space is the case a pending mention exists for.
    // Wait for its recipient rather than send prose; the composer shows
    // its sending state meanwhile. The wait is bounded: `resolveChip`
    // holds each link of a resolution, the first and each longer name the
    // chip extends into, to `MENTION_RESOLVE_TIMEOUT_MS` (the contract
    // lets a provider's resolve do I/O without timing itself); plus an IME
    // composition that was already open when Send was clicked, since a
    // settle landing under it is held until the composition ends.
    const wait = new AbortController();
    sendAttempt.current = wait;
    setSending(true);
    setError(undefined);
    let outcomes:
      | PromiseSettledResult<PendingRefusal | undefined>[]
      | undefined;
    try {
      outcomes =
        (await Promise.race([
          Promise.allSettled(
            valueRef.current.pending.map((chip) =>
              resolvePendingMention(chip.id),
            ),
          ),
          new Promise<void>((resolve) => {
            wait.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
        ])) || undefined;
    } finally {
      if (sendAttempt.current === wait) {
        sendAttempt.current = null;
        if (live.current) setSending(false);
      }
    }
    if (wait.signal.aborted || !live.current || !permitted.current) return;
    // A chip this send waited on that returned to prose would go out as a
    // name that notifies no one, after the user saw it held. Keep the
    // draft and say why, so the user can fix it (a recipient over the cap)
    // or send again to send it as text, since nothing is pending by then.
    const prose = (outcomes ?? []).flatMap((outcome) =>
      outcome.status === "fulfilled" && outcome.value ? [outcome.value] : [],
    );
    if (prose.length) {
      const why = Object.entries(pendingRefusals).flatMap(([reason, says]) => {
        const names = prose
          .filter((chip) => chip.reason === reason)
          .map((chip) => `@${chip.name}`);
        return names.length ? [`${names.join(", ")} ${says}.`] : [];
      });
      setError(
        [
          ...why,
          needsRecipient && !sendRecipients().length
            ? `${recipientHint}.`
            : `Send again to send ${prose.length > 1 ? "them" : "it"} as text.`,
        ].join(" "),
      );
      return;
    }
  }
  // Picks shown from a saved chat's copy wait for this mount's read. A newer
  // version stops Send, so the user sees the new picks before they are sent.
  // New chat never shows a copy; its rereads stay on the missing-revision guard.
  const shownPicksVersion = committedPicks.current.revision;
  if (
    reusePicks &&
    shownPicksVersion !== undefined &&
    pendingPickRead.current
  ) {
    const wait = new AbortController();
    sendAttempt.current = wait;
    setSending(true);
    setError(undefined);
    // Loading a saved draft or a retirement can replace the draft meanwhile.
    const clicked = valueRef.current;
    const files = () =>
      attachments.store
        .snapshot()
        .map((item) => item.id)
        .join();
    const clickedFiles = files();
    try {
      // A change notification replaces the read; wait for its replacement.
      for (
        let read: Promise<void> | undefined = pendingPickRead.current;
        read;
      ) {
        await Promise.race([
          read,
          new Promise<void>((resolve) => {
            wait.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (wait.signal.aborted) break;
        read =
          pendingPickRead.current === read
            ? undefined
            : pendingPickRead.current;
      }
    } finally {
      if (sendAttempt.current === wait) {
        sendAttempt.current = null;
        if (live.current) setSending(false);
      }
    }
    if (wait.signal.aborted || !live.current || !permitted.current) return;
    if (valueRef.current !== clicked || files() !== clickedFiles) {
      setError("The message changed while it waited. Check it and send again.");
      return;
    }
    if (
      picksRevision.current !== undefined &&
      picksRevision.current !== shownPicksVersion
    ) {
      setError(
        "Saved model and effort choices changed. Check them and send again.",
      );
      return;
    }
  }
  const recipientsNow = sendRecipients();
  if (needsRecipient && !recipientsNow.length) {
    setError(recipientHint);
    return;
  }
  // Tags further in the text join the toolbar's agents; together they
  // still notify at most 32, checked before anyone joins or it queues.
  if (
    routing &&
    recipientsNow.filter((person) => !referenced(person.pubkey)).length > 32
  ) {
    setError("Choose at most 32 recipients");
    return;
  }
  // Named conversations require text unless their owner explicitly permits files alone.
  if (
    !draft.trim() &&
    !value.forward &&
    !chatCards?.length &&
    ((!!submission && !submission.allowAttachmentOnly) ||
      (!sentFiles.length && !gifs?.length))
  )
    return;
  const recovering = !submission && recoveryFor(session).get(recoveryKey);
  if (recovering) {
    setAccepted(recovering);
    valueRef.current = recovering.next;
    updateDraft(recovering.next);
    input.current?.reset(recovering.next);
    return;
  }
  const flushed = flushDraft();
  if (!submission) {
    const current = viewRevision(scope, draftKey);
    diagnose("send-start", revision.current, current);
    if (flushed === "changed" || current !== revision.current) {
      diagnose("send-start-conflict", revision.current, current);
      reportConflict();
      return;
    }
  }
  const choicesNow = resolvedPicks.current;
  const picksNow = choicesNow?.source ?? committedPicks.current;
  if (pickReadFailed) return;
  if (pendingPickSaves.current || awaitingPickCommit.current) {
    setError(
      "Model and effort choices are still saving. Try sending again shortly.",
    );
    return;
  }
  // A failed save acknowledgement revokes Send before its error render commits.
  if (stickyPicks && picksRevision.current === undefined) return;
  if (
    stickyPicks &&
    (choicesNow?.value === null ||
      sessionTargets(recipientsNow.map((item) => item.pubkey)).some(
        (pubkey) => {
          const saved = picksNow.picks[pubkey];
          return (
            (saved?.model || saved?.effort) &&
            !choicesNow?.pubkeys.includes(pubkey)
          );
        },
      ))
  ) {
    setError(
      choicesNow?.error ??
        "Saved model and effort choices are still loading. Try sending again shortly.",
    );
    return;
  }
  const savedRevision = revision.current;
  const retirementCursor = draftRetirementCursor(scope, draftKey);
  let retiredByOwner = false;
  const attempt = new AbortController();
  sendAttempt.current = attempt;
  const captured = valueRef.current;
  const explicit =
    human && ownerProvenance
      ? captured.recipients
          .filter((person) => person.explicit)
          .map((person) => person.pubkey)
      : undefined;
  const capturedRecipients = routing ? recipientsNow : captured.recipients;
  // A scheduled edit sends its own files; the draft's stay staged.
  const sendingStore = (replaced ? scheduledFiles : attachments).store;
  const capturedAttachments = sendingStore.snapshot();
  const sendingFiles = () => sendingStore.snapshot();
  // Mention resolution can update recipients before their picker commits.
  // Capture only a snapshot validated for the saved choices being sent.
  const capturedPicks = picksNow.picks;
  const capturedPicksRevision = picksNow.revision;
  const capturedRunPicks = stickyPicks
    ? { ...(choicesNow?.value ?? {}) }
    : { ...capturedPicks, ...(choicesNow?.value ?? {}) };
  const command =
    onCommand &&
    at === undefined &&
    !captured.recipients.length &&
    !captured.pending?.length &&
    !captured.forward &&
    !captured.chatCards?.length &&
    !captured.gifs?.length &&
    !capturedAttachments.length &&
    captured.text.trim().startsWith("/")
      ? captured.text.trim()
      : undefined;
  // The toolbar's agents go along unless the text opens with a tag.
  const fromPill =
    routing &&
    capturedRecipients.some(
      (person) =>
        !captured.recipients.some((item) => item.pubkey === person.pubkey),
    );
  const queueable =
    at === undefined &&
    !!host &&
    ownSoloConversation &&
    !threadRootId &&
    followUpBehaviorPreference() === "queue";
  // Agents a send added are announced with Undo once its message is out; a
  // send that stops before handing off its message still names them.
  let releaseAdded = () => {};
  let handedOff = false;
  try {
    const tokens = draftTokens(captured);
    messageTokenTags(tokens);
    if (command && onCommand) {
      const handled = onCommand(command, attempt.signal);
      if (handled !== false) {
        setSending(true);
        if (await handled) {
          attempt.signal.throwIfAborted();
          if (valueRef.current !== captured) return;
          const current = viewRevision(scope, draftKey);
          if (current !== savedRevision) {
            diagnose("send-upload-conflict", savedRevision, current);
            reportConflict();
            return;
          }
          const next = mentionDraft("");
          saveDraft(next);
          completion.invalidate();
          caret.current = undefined;
          input.current?.reset(next);
          input.current?.focus();
          setError(undefined);
          automaticTag.current = undefined;
          seedClosed.current = false;
          viewerEdited.current = undefined;
          return;
        }
      }
    }
    const bringable = new Set(
      (agents?.joinable() ?? []).map((agent) => agent.pubkey),
    );
    if (
      capturedRecipients.some((p) =>
        agentUnavailable(session, p.pubkey, bringable),
      )
    )
      throw new Error(
        fromPill
          ? "An agent you're sending to is archived or being deleted. Choose another agent to send."
          : "A selected recipient is archived or being deleted. Remove it before sending.",
      );
    // Until agents are known, the new chat's start reads them and decides.
    if (
      ownSoloConversation &&
      submission &&
      pickedAgents(session.agentChoices) &&
      capturedRecipients.some(
        (person) =>
          !referenced(person.pubkey) &&
          !session.agentChoices
            .snapshot()
            .selectable.some((agent) => agent.pubkey === person.pubkey),
      )
    )
      throw new Error(
        "Only your available agents can be mentioned in Solo chats. Remove the unavailable recipient and retry.",
      );
    if (submission) {
      // SoloDraft filters the captured choices against its final recipient set.
      submission.submit(
        captured,
        attachments.store,
        routing ? capturedRecipients : undefined,
        ownSoloConversation ? capturedRunPicks : undefined,
        ownSoloConversation ? capturedPicks : undefined,
        ownSoloConversation ? capturedPicksRevision : undefined,
        ...(explicit ? [explicit] : []),
      );
      return;
    }
    let references: readonly string[] = [];
    // Undo for the agents this send added, offered once the message is out.
    let announceAdded = (_id: string, _root: string) => {};
    let recipients = capturedRecipients.map((item) => item.pubkey);
    let declinedImports: readonly string[] = [];
    if (soloConversation || ownSoloConversation) {
      admission.current = true;
      setAdmitting(true);
      ({ recipients, references } = await prepareRecipients(
        recipients,
        fromPill,
      ));
    } else if (recipients.length) {
      // An agent only an earlier Buzz runs would not answer; offer it here first.
      const lookup = oldAgents.find(captured.recipients);
      const old = lookup instanceof Promise ? await lookup : lookup;
      if (old.length) {
        setSending(true);
        setError(undefined);
        const decision = await oldAgents.ask(
          old,
          attempt.signal,
          () =>
            valueRef.current === captured &&
            sameAttachmentSelection(sendingFiles(), capturedAttachments) &&
            permitted.current,
        );
        if (decision === null) return;
        declinedImports = decision;
      }
      const channel = session.channels
        .list()
        .channels.find((item) => item.id === channelId);
      if (channel?.members && allowsOutsideMentions(channel)) {
        const current = () =>
          valueRef.current === captured &&
          sameAttachmentSelection(sendingFiles(), capturedAttachments) &&
          permitted.current;
        // The owner's agents from their other communities join first.
        let added: readonly string[] = [];
        const elsewhere = new Map(
          (agents?.joinable() ?? []).map((agent) => [agent.pubkey, agent]),
        );
        // One entry per person, however often the draft names them.
        const named = [
          ...new Map(
            captured.recipients.map((person) => [person.pubkey, person]),
          ).values(),
        ];
        const bring = named.flatMap((person) => {
          const agent = elsewhere.get(person.pubkey);
          return agent && !channel.members?.includes(person.pubkey)
            ? [agent]
            : [];
        });
        const dm = channel.channelType === "dm";
        const addsAgents =
          dm && directMessageAddsAgents(session, channel, fixedDm);
        if (bring.length && (!dm || addsAgents)) {
          setSending(true);
          setError(undefined);
          const brought = await bringing.prepare(
            bring,
            attempt.signal,
            current,
          );
          if (brought === null) return;
          added = brought;
        }
        const missing = named.filter(
          (person) =>
            !channel.members?.includes(person.pubkey) &&
            !added.includes(person.pubkey),
        );
        if (missing.length) {
          // The draft carries the decision: the viewer's own agents and
          // the people switched on join first, everyone else is a reference.
          // In a DM only agents have a switch.
          setSending(true);
          setError(undefined);
          const decision = await outside.prepare(
            missing,
            attempt.signal,
            current,
          );
          references = decision.references;
          announceAdded = decision.announce;
          releaseAdded = decision.release;
        }
        recipients = recipients.filter((key) => !references.includes(key));
      }
    }
    attempt.signal.throwIfAborted();
    if (sendingFiles().some((item) => item.status === "error")) return;
    if (
      valueRef.current !== captured ||
      !sameAttachmentSelection(sendingFiles(), capturedAttachments)
    )
      return;
    const preparedRevision = viewRevision(scope, draftKey);
    if (preparedRevision !== savedRevision) {
      diagnose("send-prepare-conflict", savedRevision, preparedRevision);
      reportConflict();
      return;
    }
    const content =
      threadRootId && mediaTimeSeconds !== undefined
        ? mediaTimeReply(mediaTimeSeconds, composerMarkdown(captured))
        : composerMarkdown(captured);
    const explicitRecipientIds = explicit?.filter((id) =>
      recipients.includes(id),
    );
    // Alone with agents, the toolbar keeps the agents; the next draft starts empty.
    const next = routing
      ? mentionDraft("")
      : rememberedMentions(session, captured, recipients);
    // Only agents this message still addresses are asked for a model or effort.
    const addressedNow = sessionTargets(recipients);
    const sentPicks: MentionPicks = Object.fromEntries(
      Object.entries(capturedRunPicks).filter(([key]) =>
        addressedNow.includes(key),
      ),
    );
    const tuned = Object.keys(sentPicks).length > 0;
    const linkedChats = chatLinkIds(content, channels());
    if (linkedChats.length) {
      setSending(true);
      setError(undefined);
      const current = () =>
        permitted.current &&
        valueRef.current === captured &&
        viewRevision(scope, draftKey) === savedRevision &&
        sameAttachmentSelection(sendingFiles(), capturedAttachments);
      if (!(await linkSharing.prepare(linkedChats, attempt.signal, current)))
        return;
      attempt.signal.throwIfAborted();
      const publishRevision = viewRevision(scope, draftKey);
      if (publishRevision !== savedRevision) {
        diagnose("send-publish-conflict", savedRevision, publishRevision);
        reportConflict();
        return;
      }
      if (!current()) return;
    }
    // Every prompt passed, so this message goes out to who was declined.
    oldAgents.decline(declinedImports);
    // The reader keeps the reply this draft is aimed at beside the draft. A
    // send that lands once this composer is gone, where its reader cannot
    // hear of it, still answers that reply.
    const answered = (sent: string) => {
      if (threadKey)
        retireReplyTarget(session, scope, threadKey, replyParentId);
      announceAdded(sent, threadRootId ? (sourceRootId ?? threadRootId) : sent);
    };
    // Destination and content are fixed here; a background send never retargets.
    function publishNow(
      uploaded: readonly UploadedAttachment[],
      sender: RelaySession,
    ): string;
    function publishNow(
      uploaded: readonly UploadedAttachment[],
      sender: ComposerSession,
    ): string | Promise<string>;
    function publishNow(
      uploaded: readonly UploadedAttachment[],
      sender: ComposerSession,
    ) {
      if (compactingNow(recipients))
        throw new Error("Wait for compaction to finish, or interrupt it.");
      const publish = () =>
        sendWithOwnerMentions(
          sender,
          explicitRecipientIds,
          () => publishMessage(uploaded, sender),
          sourceRootId && threadRootId
            ? { anchorId: threadRootId, threadId: sourceRootId }
            : undefined,
        );
      if (!tokens.length) return publish();
      // A detached window's relay connection would drop the chips.
      const main = fullSession(sender);
      if (!main) throw new Error("Send chips from the main window.");
      return signMessageTokens(tokens, publish);
    }
    function publishMessage(
      uploaded: readonly UploadedAttachment[],
      sender: ComposerSession,
    ) {
      if (at !== undefined) {
        const main = fullSession(sender);
        if (!main?.scheduledSends)
          throw new Error("Schedule messages from the main window.");
        const rootId = sourceRootId ?? threadRootId;
        const template = rootId
          ? main.messages.replyTemplate(
              channelId,
              rootId,
              content,
              recipients,
              uploaded,
              // An edit keeps the reply's parent and media target.
              replaced ? replaced.parentId : replyParentId,
              references,
              sentPicks,
              replaced ? replaced.mediaTargetUrl : mediaTargetUrl,
            )
          : main.messages.sendTemplate(
              channelId,
              content,
              recipients,
              uploaded,
              references,
              sentPicks,
            );
        if (replaced)
          return main.scheduledSends
            .edit(
              replaced.id,
              template,
              replaced.chips && uploaded.map((file) => file.url),
            )
            .then(() => {
              notify(
                replaced.at <= Date.now() / 1000
                  ? "Updated and sending now"
                  : "Scheduled message updated",
                "success",
              );
              return "";
            });
        // No row appears until it is sent, so there is no id to report.
        return main.scheduledSends.schedule(template, at).then(
          (id) => {
            notify(`Message scheduled for ${sendTimePhrase(at)}`, "success", {
              label: "Edit",
              onClick: () => {
                const scheduled = main.scheduledSends;
                const item = scheduled
                  ?.snapshot()
                  .schedules.find((entry) => entry.id === id);
                if (
                  !scheduled?.limits.accepting ||
                  !item ||
                  item.state !== "pending" ||
                  item.unconfirmed ||
                  !item.message
                ) {
                  notify(
                    "This scheduled message can no longer be edited.",
                    "info",
                  );
                  return;
                }
                requestScheduledEdit(item);
                if (!presentedRef.current)
                  onOpenLink?.(
                    conversationLink(item.channelId ?? channelId, item.rootId),
                  );
              },
            });
            return "";
          },
          (error: unknown) => {
            // It may be scheduled: its row shows the check, so the draft
            // goes rather than tempting a second copy.
            // Unless no copy was kept: then the draft is the only one.
            if (!(error instanceof ScheduleUnconfirmed) || !error.saved)
              throw error;
            notify(error.message, "info");
            return "";
          },
        );
      }
      if (sender.sendDraft && !threadRootId) {
        return sender
          .sendDraft({
            text: content,
            ...(captured.forward ? { forward: captured.forward } : {}),
            draft: savedRevision ?? "null",
            retirementCursor,
            mentions: recipients,
            attachments: uploaded,
            references,
            picks: sentPicks,
          })
          .then(({ id, retirement }) => {
            retiredByOwner = retirement !== "failed";
            return id;
          });
      }
      if (captured.forward) {
        const main = fullSession(sender);
        if (!main && sender.forwarding)
          return sender.forwarding.send(
            captured.forward,
            content,
            recipients,
            uploaded,
            references,
            sentPicks,
          );
        if (!main || !forwarded.row || forwarded.blocked)
          throw new Error(
            "Couldn't load this message. Remove it or try pasting again.",
          );
        return main.messages.forward(
          channelId,
          forwarded.row,
          forwarded.name,
          content,
          undefined,
          {
            ...(threadRootId ? { rootId: sourceRootId ?? threadRootId } : {}),
            ...(replyParentId ? { parentId: replyParentId } : {}),
            ...(mediaTargetUrl ? { mediaTargetUrl } : {}),
            mentions: recipients,
            references,
            attachments: uploaded,
            picks: sentPicks,
          },
        );
      }
      return threadRootId
        ? sender.messages.reply(
            channelId,
            sourceRootId ?? threadRootId,
            content,
            recipients,
            uploaded,
            ...(replyParentId || references.length || tuned || mediaTargetUrl
              ? [replyParentId]
              : []),
            ...(references.length || tuned || mediaTargetUrl
              ? [references]
              : []),
            ...(tuned || mediaTargetUrl ? [sentPicks] : []),
            ...(mediaTargetUrl ? [mediaTargetUrl] : []),
          )
        : references.length || tuned
          ? sender.messages.send(
              channelId,
              content,
              recipients,
              uploaded,
              undefined,
              references,
              ...(tuned ? [sentPicks] : []),
            )
          : sender.messages.send(channelId, content, recipients, uploaded);
    }
    const publish = (
      uploaded: readonly UploadedAttachment[],
      validated = false,
    ) => {
      if (compactingNow(recipients))
        throw new Error("Wait for compaction to finish, or interrupt it.");
      // A send is an agent follow-up unless it addresses a confirmed person
      // (a loaded, non-agent profile). Those, and untagged conversation in
      // a shared chat, go out now; recipients still being classified keep
      // the owner's queue preference. The recipients are the fresh ones,
      // without references: someone may have joined or left since.
      const profiles = session.profiles.snapshot();
      if (
        !queueable ||
        !host ||
        !recipients.length ||
        soloHasPeople(
          recipients,
          session.viewer,
          profiles,
          knownAgentPubkeys(profiles, session.agentChoices.snapshot()),
        )
      ) {
        const gate =
          host &&
          !captured.forward &&
          heldBySendGate(
            extensions?.sendGates,
            {
              channelId,
              ...(threadRootId
                ? { threadRootId: sourceRootId ?? threadRootId }
                : {}),
              ...(threadRootId && replyParentId
                ? { parentId: replyParentId }
                : {}),
              text: content,
              recipients,
              references,
              attachments: uploaded,
              picks: sentPicks,
              ...(threadRootId && mediaTargetUrl
                ? { mediaTarget: mediaTargetUrl }
                : {}),
              ...(tokens.length ? { tokens } : {}),
            },
            host,
          );
        if (gate === true) return undefined;
        if (gate) throw new Error(gate.refuse);
        return publishNow(uploaded, session);
      }
      const message = {
        channelId,
        ...(captured.forward ? { forward: captured.forward } : {}),
        text: content,
        recipients,
        attachments: uploaded,
        references,
        picks: sentPicks,
        ...(explicitRecipientIds ? { explicitRecipientIds } : {}),
        ...(tokens.length ? { tokens } : {}),
      };
      const send = followUpMessage(
        host,
        message,
        captured.forward && forwarded.row
          ? { row: forwarded.row, name: forwarded.name }
          : undefined,
      );
      handedOff = true;
      return followUpQueue(host).submit(
        {
          ...message,
          message,
          beforeRelease: send.beforeRelease,
          ready: send.ready,
          publish: (recovery) => {
            if (compactingNow(recipients))
              throw new Error(
                "Wait for compaction to finish, or interrupt it.",
              );
            return send.publish(recovery);
          },
          onSend: (id) => {
            answered(id);
            if (live.current) onSend?.(id);
          },
        },
        validated,
      );
    };
    let id: string | undefined;
    if (!replaced && capturedAttachments.length && !fullSession(session)) {
      setSending(true);
      const uploaded = await attachments.store.prepareForSend(attempt.signal);
      attempt.signal.throwIfAborted();
      // The detached owner receives the revision captured for this send.
      const current = viewRevision(scope, draftKey);
      if (current !== savedRevision) {
        diagnose("send-publish-conflict", savedRevision, current);
        reportConflict();
        return;
      }
      id = await publish(uploaded);
    } else if (!replaced && capturedAttachments.length) {
      // The revision acceptance saves; remembered agents are not a draft.
      const followup = JSON.stringify(mentionDraft(""));
      // Name it as the sidebar does; a thread link opens the thread.
      const listed = channels().find((channel) => channel.id === channelId);
      const name = channelText({ ...listed, name: channelName });
      handedOff = true;
      sendInBackground(
        session,
        recoveryKey,
        channelId,
        {
          name: threadRootId ? `thread in ${name}` : name,
          // A huddle opens from its entry point, never by its room's link.
          ...(listed?.huddle
            ? {}
            : { link: conversationLink(channelId, threadRootId) }),
        },
        capturedAttachments,
        async (uploaded) => {
          // Report a synchronous publication before the new row can render.
          const result = publish(uploaded);
          const sent = typeof result === "string" ? result : await result;
          if (sent) answered(sent);
          if (sent && live.current) onSend?.(sent);
        },
        (files, preparationError) => {
          // Only the original saved draft or the untouched follow-up can be
          // restored. A later edit belongs to its author, not this job.
          if (!flushPendingDraft(scope, draftKey)) return "conflict";
          const current = viewRevision(scope, draftKey);
          const capturedRevision = JSON.stringify(captured);
          const cleared = (raw: string | null | undefined) => {
            if (!raw) return false;
            try {
              const draft = mentionDraft(JSON.parse(raw));
              return (
                !draft.text.trim() &&
                !draft.recipients.length &&
                !draft.forward &&
                !composerMarkdown(draft).trim()
              );
            } catch {
              return false;
            }
          };
          if (
            live.current &&
            !cleared(JSON.stringify(valueRef.current)) &&
            (valueRef.current.text !== next.text ||
              JSON.stringify(valueRef.current.recipients) !==
                JSON.stringify(next.recipients) ||
              JSON.stringify(valueRef.current.chatCards ?? []) !==
                JSON.stringify(next.chatCards ?? []) ||
              JSON.stringify(valueRef.current.forward) !==
                JSON.stringify(next.forward) ||
              JSON.stringify(valueRef.current.gifs ?? []) !==
                JSON.stringify(next.gifs ?? [])) &&
            JSON.stringify(valueRef.current) !== capturedRevision
          )
            return "conflict";
          if (
            current !== savedRevision &&
            current !== followup &&
            current !== capturedRevision &&
            !(
              cleared(current) &&
              (!live.current || cleared(JSON.stringify(valueRef.current)))
            ) &&
            !(
              live.current &&
              current === JSON.stringify(valueRef.current) &&
              valueRef.current.text === next.text &&
              JSON.stringify(valueRef.current.recipients) ===
                JSON.stringify(next.recipients) &&
              JSON.stringify(valueRef.current.chatCards ?? []) ===
                JSON.stringify(next.chatCards ?? []) &&
              JSON.stringify(valueRef.current.forward) ===
                JSON.stringify(next.forward) &&
              JSON.stringify(valueRef.current.gifs ?? []) ===
                JSON.stringify(next.gifs ?? [])
            )
          )
            return "conflict";
          const target = attachmentDraft(
            session,
            recoveryKey,
            channelId,
            false,
            host ? [scope, `${draftKey}:files`] : undefined,
          );
          if (target.snapshot().length) return "conflict";
          if (
            current !== capturedRevision &&
            replaceView(scope, draftKey, current, captured) !== "saved"
          )
            return false;
          if (!target.adopt(files)) return false;
          recoveryFor(session).delete(recoveryKey);
          // The whole captured pick set returns with the whole draft; the
          // recipient filter above applies again on the next send.
          notifyRecovered(session, recoveryKey, {
            draft: captured,
            picks: capturedPicks,
            preparationError,
          });
          return true;
        },
        attachments.store,
      );
    } else {
      // prepareRecipients just refreshed membership; nothing awaited since,
      // unless a scheduled edit waited for its new files to upload.
      const waits = capturedAttachments.some((item) => !item.uploaded);
      if (waits) setSending(true);
      const uploaded = capturedAttachments.length
        ? await sendingStore.prepareForSend(attempt.signal)
        : [];
      attempt.signal.throwIfAborted();
      const result = publish(uploaded, !waits);
      if (typeof result !== "string") setSending(true);
      id = typeof result === "string" ? result : await result;
      if (id)
        announceAdded(id, threadRootId ? (sourceRootId ?? threadRootId) : id);
    }
    // Nothing is saved for the remembered agents: this composer shows them
    // in memory, and any composer here, on any device, seeds them from the
    // sent message once it lands (see seedMentions).
    const followUp = next;
    const pending = {
      next: mentionDraft(""),
      revision: savedRevision,
      retirementCursor,
      retiredByOwner,
    };
    recoveryFor(session).set(recoveryKey, pending);
    setAccepted(pending);
    // A send answers the details read over this composer, as ✕ closes them.
    // It names the details it was sent under: by now the reader may have
    // opened another layer, which stays.
    const details = layerAddress?.open;
    if (
      composerView &&
      details?.messageId &&
      layerInView(details, channelId, composerView)
    )
      layerAddress?.dismiss(details);
    sendingStore.clear();
    completion.invalidate();
    clearMediaTime?.();
    const changed =
      JSON.stringify(followUp) !== JSON.stringify(valueRef.current);
    valueRef.current = followUp;
    updateDraft(followUp);
    // The toolbar keeps whoever heard this message for the follow-up; a
    // reference named only this message.
    if (routing) {
      setRouted(
        capturedRecipients.filter((person) =>
          recipients.includes(person.pubkey),
        ),
      );
      setReplacedKey(undefined);
      keepPick(null);
    }
    if (!stickyPicks) setPicks({});
    // An unchanged prefill may not render. Do not leave a caret command for
    // the next keystroke to consume after inserting its first character.
    caret.current = changed ? followUp.text.length : undefined;
    input.current?.reset(followUp);
    input.current?.focus();
    if (!changed)
      input.current?.setSelectionRange(
        followUp.text.length,
        followUp.text.length,
      );
    setError(undefined);
    // A plugin's default addresses each new message: a follow-up that
    // addresses no one is tagged for it again.
    autoTagged.current =
      pluginDefault && !followUp.recipients.length ? undefined : draftKey;
    automaticTag.current = followUp.recipients.length
      ? JSON.stringify(followUp)
      : undefined;
    // The typed draft that closed seeding is gone: the follow-up is this
    // composer's own, settled for the message on screen like an edit, so a
    // newer message of the viewer's seeds over it once it lands. The typed
    // draft was not seeking, so the window is read here, not from render.
    seedClosed.current = false;
    viewerEdited.current = undefined;
    const latest = threadSeed ?? (seedsFromWindow ? windowSeed() : undefined);
    if (latest) seedApplied.current = seedKey(latest);
    if (id) onSend?.(id);
    if (replaced) {
      // The edit never wrote the saved draft. The draft set aside for it
      // comes back, and leaving the edit reads any newer saved one.
      recoveryFor(session).delete(recoveryKey);
      setAccepted(undefined);
      replacingRef.current = undefined;
      setReplacing(undefined);
      restoreBeforeEdit();
    } else finishDraft(pending);
  } catch (reason) {
    if (live.current && !attempt.signal.aborted) {
      const failure = reason instanceof Error ? reason.message : String(reason);
      setError(failure);
      setFailedSend(failure);
    }
  } finally {
    if (!handedOff) releaseAdded();
    admission.current = false;
    if (sendAttempt.current === attempt) {
      // A change saved elsewhere during an attempt that did not send is a
      // conflict even if its notification arrives after the attempt ends.
      reconcileDraft();
      sendAttempt.current = null;
      if (live.current) {
        setSending(false);
        setAdmitting(false);
      }
    }
  }
}
