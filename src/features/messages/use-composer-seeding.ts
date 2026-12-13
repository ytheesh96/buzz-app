import {
  outsideMentionReferences,
  mentionAdmission,
  pastedMentionRecipient,
} from "./mention-admission";

import type { useMessageEdit } from "./useMessageEdit";

import { knownAgentPubkeys } from "../agents/known";
import {
  seedAgents,
  seedEvidenceSettled,
  seedMentions,
} from "./remembered-mentions";
import { rememberAgentsPreference } from "./mention-preferences";

import { useChosenAgent } from "../solo/default-agent";

import { soloAgentsOnly, soloHasPeople } from "../solo/people";

import type { useAttachmentDraft } from "./attachment-draft";

import { useEffect, useCallback, useRef, useSyncExternalStore } from "react";

import { readView, writeView } from "../../shared/view-state";

import { mentionDraft, type MentionRecipient } from "./mention-draft";

import type { useCompletionEditor } from "../conversation/useCompletionEditor";

import type { ComposerInputElement } from "./composer-dom";

import type { OwnedComposerProps } from "./MessageComposer.types";

import {
  untouchedDraft,
  noSubscription,
  wellFormedRecipient,
  routedKey,
} from "./composer-helpers";

import type { useComposerInsertion } from "./use-composer-insertion";

import type { useComposerDraft } from "./use-composer-draft";

import type { RefObject } from "react";
import type { latestOwnMessage } from "./remembered-mentions";

/** Which agents a fresh draft starts with (the chosen, latest or default
 * agent), the prefill effects that apply them, and the recipient checks
 * `send` runs before it publishes (`prepareRecipients`). */
export function useComposerSeeding({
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
}: {
  session: OwnedComposerProps["session"];
  scope: OwnedComposerProps["scope"];
  channelId: OwnedComposerProps["channelId"];
  threadRootId: OwnedComposerProps["threadRootId"];
  submission: OwnedComposerProps["submission"];
  requireMention: NonNullable<OwnedComposerProps["requireMention"]>;
  valueRef: ReturnType<typeof useComposerDraft>["valueRef"];
  routed: ReturnType<typeof useComposerDraft>["routed"];
  value: ReturnType<typeof useComposerDraft>["value"];
  presented: ReturnType<typeof useComposerDraft>["presented"];
  updateDraft: ReturnType<typeof useComposerDraft>["updateDraft"];
  draftKey: ReturnType<typeof useComposerDraft>["draftKey"];
  conflict: ReturnType<typeof useComposerDraft>["conflict"];
  accepted: ReturnType<typeof useComposerDraft>["accepted"];
  draft: ReturnType<typeof useComposerDraft>["draft"];
  solo: ReturnType<typeof useComposerDraft>["solo"];
  withPeople: ReturnType<typeof useComposerDraft>["withPeople"];
  mentionRoster: ReturnType<typeof useComposerDraft>["mentionRoster"];
  setReplacedKey: ReturnType<typeof useComposerDraft>["setReplacedKey"];
  setRouted: ReturnType<typeof useComposerDraft>["setRouted"];
  admits: ReturnType<typeof useComposerDraft>["admits"];
  defaultMention: ReturnType<typeof useComposerDraft>["defaultMention"];
  replaced: ReturnType<typeof useComposerDraft>["replaced"];
  agentChoices: ReturnType<typeof useComposerDraft>["agentChoices"];
  automaticTag: ReturnType<typeof useComposerDraft>["automaticTag"];
  sendPending: ReturnType<typeof useComposerDraft>["sendPending"];
  pluginSeeds: ReturnType<typeof useComposerDraft>["pluginSeeds"];
  workspaceDefaults: ReturnType<typeof useComposerDraft>["workspaceDefaults"];
  seededKey: ReturnType<typeof useComposerDraft>["seededKey"];
  seedClosed: ReturnType<typeof useComposerDraft>["seedClosed"];
  seedApplied: ReturnType<typeof useComposerDraft>["seedApplied"];
  seedSource:
    | OwnedComposerProps["threadSeed"]
    | ReturnType<typeof latestOwnMessage>;
  seedKey: ReturnType<typeof useComposerDraft>["seedKey"];
  input: RefObject<ComposerInputElement | null>;
  editing: ReturnType<typeof useMessageEdit>;
  routing: boolean;
  referenced: (pubkey: string) => boolean;
  named: readonly Readonly<{
    pubkey: string;
    name: string;
    explicit?: true;
    agent?: true;
  }>[];
  addressed:
    | readonly Readonly<{
        pubkey: string;
        name: string;
        explicit?: true;
        agent?: true;
      }>[]
    | { pubkey: string; name: string }[];
  pillKey: string;
  attachments: ReturnType<typeof useAttachmentDraft>;
  completion: ReturnType<typeof useCompletionEditor>;
  replaceRecipients: ReturnType<
    typeof useComposerInsertion
  >["replaceRecipients"];
  insert: ReturnType<typeof useComposerInsertion>["insert"];
  currentAdmission: () => boolean;
}) {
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
  return {
    seededRoute,
    autoTagged,
    viewerEdited,
    needsRecipient,
    recipientHint,
    prepareRecipients,
    seeding,
    untagged,
  };
}
