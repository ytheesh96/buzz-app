// The conversation before a turn's message, as its agent is shown it. Each
// harness says which messages its session has seen; Codex reads its own window.
import { CONTEXT_LIMIT } from "../../bundled/claude-code/prompt";
import { abortable } from "../../shared/abortable";
import { attestedOwner } from "../agents/owner-attestation";
import type { AgentReads, ChannelFacts } from "../agents/reads";
import {
  type EventData,
  hasEventProof,
  type ReadFilter,
  type RelayEvent,
} from "../relay/events";
import { ReadError } from "../relay/errors";
import { foldMessages, messageAuthor } from "../relay/fold";
import { scanRelayEvents } from "../relay/scan-events";
import { readSubthread } from "../relay/subthread";
import { threadReference } from "../relay/thread-reference";
import { readAuthorNames } from "./author-names";
import { type ContextMessage, editedTags } from "./turn-records";

/** How long a turn waits for the conversation before going without it. */
const CONVERSATION_READ_TIMEOUT_MS = 4_000;
const CHAT = [9, 40002];
const CHANGES = [40003, 5, 9005];

/** Picks the messages after `seen`, the newest its session was shown. A session
 * already has its own replies; a new one, at 0, is shown them too. */
export const unseenAfter =
  (seen: number, pubkey: string) => (earlier: readonly EventData[]) =>
    earlier.filter(
      (item) => item.created_at > seen && (!seen || item.pubkey !== pubkey),
    );

/** Reads all the edits and deletions of these messages, or fails. */
export async function readChanges(
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  channelId: string,
  messages: readonly EventData[],
) {
  if (!messages.length) return [];
  const changes: EventData[] = [];
  const complete = await scanRelayEvents(
    (filters) => read(filters as readonly ReadFilter[]),
    {
      kinds: CHANGES,
      "#h": [channelId],
      "#e": messages.map(({ id }) => id),
    },
    (item) => {
      if (CHANGES.includes(item.kind)) changes.push(item);
      return true;
    },
  );
  if (!complete)
    throw new ReadError("unavailable", "Too many edits to read them all");
  return changes;
}

/** The messages as their timeline shows them now: edited ones as their edits
 * leave them, deleted ones left out. An owner's edit of their agent's
 * message counts by the agent's profile, so it fails if that can't be read. */
export async function currentMessages(
  channelId: string,
  messages: readonly EventData[],
  changes: readonly EventData[],
  reads?: Pick<AgentReads, "profile" | "profiles">,
  signingAuthority?: string,
): Promise<ContextMessage[]> {
  const raw = new Map(messages.map((item) => [item.id, item]));
  // Only a message someone else edited needs its author's owner.
  const authors = new Set(
    changes.flatMap((change) =>
      change.tags.flatMap(([name, id]) => {
        const target =
          change.kind === 40003 && name === "e" && id ? raw.get(id) : undefined;
        const author = target && messageAuthor(target, signingAuthority);
        return author && author !== change.pubkey ? [author] : [];
      }),
    ),
  );
  if (authors.size)
    await reads?.profiles([...authors]).catch((error: unknown) => {
      // Whatever the reason, it costs the turn its history, not the turn.
      throw new ReadError(
        "unavailable",
        `Could not read whose agents were edited: ${error}`,
      );
    });
  const owners = new Map<string, { owner: string; profile: RelayEvent }>();
  await Promise.all(
    [...authors].map(async (author) => {
      const profile = reads?.profile(author);
      if (!profile || !hasEventProof(profile)) return;
      const owner = await attestedOwner(profile);
      if (owner) owners.set(author, { owner, profile });
    }),
  );
  for (const change of changes) raw.set(change.id, change);
  return foldMessages(channelId, "", [...messages, ...changes], {
    includeReplies: true,
    signingAuthority,
    agentOwner: (author) => {
      const verified = owners.get(author);
      return verified && reads?.profile(author) === verified.profile
        ? verified.owner
        : undefined;
    },
  }).flatMap((shown) => {
    const message = raw.get(shown.id);
    if (!message) return [];
    const edit = shown.editId ? raw.get(shown.editId) : undefined;
    return {
      ...message,
      content: shown.sourceContent ?? shown.content,
      tags: editedTags(
        message.tags,
        (edit ?? message).tags,
        (shown.emoji ?? []).map(({ shortcode, url }) => [
          "emoji",
          shortcode,
          url,
        ]),
      ).map((tag) => [...tag]),
      ...(edit ? { edit } : {}),
    };
  });
}

/** Reads the messages before `event` in its thread, or in its channel when
 * `topLevel` or a DM, with the names of the people in them. One that cannot
 * be read in time is empty: the turn runs without it. */
export async function readConversation(
  reads: AgentReads | undefined,
  {
    label,
    event,
    channelId,
    channel,
    topLevel,
    resumed = false,
    route,
    owed = [],
    unseen,
  }: Readonly<{
    /** The harness, as its log names it. */
    label: string;
    event: EventData;
    channelId: string;
    channel: Pick<ChannelFacts, "dm" | "starting"> | undefined;
    topLevel: boolean;
    /** Given again after a reload stopped it: messages after it count too. */
    resumed?: boolean | undefined;
    /** The subthread of `root` under `parent` the turn is in, if any. */
    route?: Readonly<{ root: string; parent: string }> | undefined;
    /** Messages to read by id, however far back they are, and to show before
     * any others. */
    owed?: readonly string[] | undefined;
    /** Those of the messages, oldest first, that the session was not shown. */
    unseen: (earlier: readonly EventData[]) => readonly EventData[];
  }>,
) {
  const thread = threadReference(event);
  const rootId = route?.root ?? thread?.rootId ?? event.id;
  const inThread = !!(thread || (resumed && !channel?.dm)) && !topLevel;
  const window = inThread || channel?.dm || topLevel;
  const signingAuthority = reads?.workflowAuthority();
  let context: readonly ContextMessage[] = [];
  let total = 1;
  // A chat its owner is still creating has nothing earlier to read.
  if (reads && !channel?.starting && (window || owed.length))
    try {
      const signal = AbortSignal.timeout(CONVERSATION_READ_TIMEOUT_MS);
      const roots = [...new Set([rootId, ...(route ? [route.parent] : [])])];
      const read = (filters: readonly ReadFilter[]) =>
        reads.read(filters, signal);
      const inChannel = { "#h": [channelId] };
      const events = await read([
        ...(inThread
          ? [
              { ids: roots, ...inChannel, limit: roots.length },
              { kinds: CHAT, ...inChannel, "#e": [rootId], limit: 200 },
            ]
          : window
            ? [{ kinds: CHAT, ...inChannel, limit: CONTEXT_LIMIT + 1 }]
            : []),
        ...(owed.length
          ? [{ ids: [...owed], ...inChannel, limit: owed.length }]
          : []),
      ]);
      let earlier: readonly EventData[] = [
        ...new Map(events.map((item) => [item.id, item])).values(),
      ]
        .filter(
          (item) =>
            CHAT.includes(item.kind) &&
            item.tags.some(
              ([name, value]) => name === "h" && value === channelId,
            ) &&
            item.id !== event.id &&
            (resumed || item.created_at <= event.created_at),
        )
        .sort((a, b) => a.created_at - b.created_at);
      if (route && event.id !== route.parent)
        earlier = (
          await readSubthread(
            earlier,
            { channel: channelId, root: route.root, anchor: route.parent },
            CHAT,
            read,
          )
        ).events;
      const fresh = unseen(earlier);
      const current = await abortable(
        currentMessages(
          channelId,
          fresh,
          await readChanges(read, channelId, fresh),
          reads,
          signingAuthority,
        ),
        signal,
      );
      total += earlier.length - (fresh.length - current.length);
      // A prompt shows the last of these: the owed ones and the newest others,
      // in the order they were sent.
      const others = current.filter(({ id }) => !owed.includes(id));
      const room = CONTEXT_LIMIT - (current.length - others.length);
      const left = new Set(others.slice(0, room > 0 ? -room : undefined));
      context = [...left, ...current.filter((item) => !left.has(item))];
    } catch (error) {
      console.warn(`${label} could not read the conversation`, error);
    }
  const names = await readAuthorNames(
    reads,
    [event, ...context.slice(-CONTEXT_LIMIT)],
    signingAuthority,
  );
  return {
    /** Whether it is the event's thread, not its channel, that was read. */
    inThread,
    context,
    total,
    names,
    ...(signingAuthority ? { signingAuthority } : {}),
  };
}
