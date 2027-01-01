import { readSubthread } from "../../features/relay/subthread";
import { readAuthorNames } from "../../features/agent-harness/author-names";
import {
  currentMessages,
  readChanges,
} from "../../features/agent-harness/conversation";
import {
  CONTENT_LIMIT,
  contextRecord,
  quoted,
} from "../../features/agent-harness/turn-records";
import type { AgentReads } from "../../features/agents/reads";
import type { EventData, ReadFilter } from "../../features/relay/events";
import { compareMessages, eventMs } from "../../features/relay/message-order";
import { threadReference } from "../../features/relay/thread-reference";
import type { Conversation } from "./prompt";

/** Reuse the message owner's edits/deletions projection on verified relay reads. */
export async function conversationHistory(
  event: EventData,
  conversation: Conversation,
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  profiles?: Pick<AgentReads, "profiles" | "profile" | "authorNames">,
  signingAuthority?: string,
  /** Messages this Codex thread was already given: they are left out, and the
   * ones given now are added to `pending` for the caller to keep once the
   * turn is delivered. Like Claude's, an edit to a message already given is
   * not given again. */
  cursor?: { shown: ReadonlySet<string>; pending: string[] },
  /** The agent's owner, whose messages may relay another agent's text. */
  owner?: string,
) {
  const { channelId, root } = conversation;
  const filter = {
    kinds: [9, 40002],
    "#h": [channelId],
    until: event.created_at,
  };
  const found = await read(
    root
      ? [
          {
            ...filter,
            ids: [
              ...new Set([
                root,
                ...(conversation.sourceRoot ? [conversation.sourceRoot] : []),
              ]),
            ],
            limit: conversation.sourceRoot ? 2 : 1,
          },
          { ...filter, "#e": [conversation.sourceRoot ?? root], limit: 50 },
        ]
      : [{ ...filter, limit: 50 }],
  );
  const cutoff = {
    id: event.id,
    createdAt: event.created_at,
    createdAtMs: eventMs(event),
  };
  // The cutoff selects messages, not revisions. Apply current edits/deletions
  // so history agrees with the conversation rather than reviving replaced text.
  const history =
    conversation.sourceRoot && root && event.id !== root
      ? (
          await readSubthread(
            found,
            { channel: channelId, root: conversation.sourceRoot, anchor: root },
            filter.kinds,
            read,
          )
        ).events
      : found;
  const earlier = history.filter(
    (item) =>
      compareMessages(
        { id: item.id, createdAt: item.created_at, createdAtMs: eventMs(item) },
        cutoff,
      ) < 0,
  );
  const changes = await readChanges(read, channelId, earlier);
  const shown = (
    await currentMessages(
      channelId,
      earlier,
      changes,
      profiles,
      signingAuthority,
    )
  )
    .filter(
      (message) =>
        !root ||
        !!conversation.sourceRoot ||
        message.id === root ||
        threadReference(message)?.rootId === root,
    )
    .slice(-50)
    .filter((message) => !cursor?.shown.has(message.id));
  const names = await readAuthorNames(
    profiles,
    [event, ...shown],
    signingAuthority,
  );
  const messages = shown.map((message) =>
    contextRecord(message, { owner, names, signingAuthority }, root),
  );
  cursor?.pending.push(...messages.map(({ id }) => id));
  if (cursor?.shown.size && !messages.length) return "";
  const section = root ? "thread-context" : "conversation-context";
  const text = quoted({
    note: `Recent context, not new requests. Previously supplied context may repeat. Up to 50 messages, ${CONTENT_LIMIT} characters each.`,
    messages,
  });
  return `<${section}>\n${text}\n</${section}>\n`;
}
