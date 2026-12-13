import type { ComposerSession } from "./composer-session";
import type { MentionDraft, MentionRecipient } from "./mention-draft";

export const noChannels: ReturnType<ComposerSession["channels"]["list"]> = {
  status: "idle",
  channels: [],
};
export const noSubscription = () => () => {};
export const noAgents: readonly string[] = [];
export const cannotOpen = () => false;
/** What `MentionRecipient` promises, checked where one arrives from a
 * contribution: a 64-hex pubkey and a non-empty name. */
export function wellFormedRecipient(
  recipient: unknown,
): recipient is MentionRecipient {
  if (typeof recipient !== "object" || recipient === null) return false;
  const { pubkey, name } = recipient as { pubkey?: unknown; name?: unknown };
  return (
    typeof pubkey === "string" &&
    /^[0-9a-f]{64}$/.test(pubkey) &&
    typeof name === "string" &&
    !!name.trim()
  );
}
/** Why a pending mention returned to prose, as the send it held tells it. */
export const pendingRefusals = {
  unresolved: "could not be confirmed as one person or agent",
  unavailable: "could not be tagged here",
  limit: "could not be tagged: a message can tag at most 32 recipients",
  length: "could not be tagged: the message would be too long",
} as const;
export type PendingRefusal = {
  name: string;
  reason: keyof typeof pendingRefusals;
};

export function routedKey(agents: readonly MentionRecipient[]) {
  return agents.map((agent) => agent.pubkey).join(",");
}

/** No text, mention, chat card or GIF: nothing the user has put in yet. */
export function untouchedDraft(draft: MentionDraft) {
  return (
    !draft.text &&
    !draft.recipients.length &&
    !draft.chatCards?.length &&
    !draft.gifs?.length &&
    !draft.forward
  );
}

/** The link that opens a conversation, or a thread in it. */
export function conversationLink(channelId: string, threadRootId?: string) {
  return threadRootId
    ? `buzz://message?${new URLSearchParams({ channel: channelId, id: threadRootId, thread: threadRootId })}`
    : `buzz://channel/${encodeURIComponent(channelId)}`;
}

export function sameAttachmentSelection(
  left: readonly { id: string }[],
  right: readonly { id: string }[],
) {
  return (
    left.length === right.length &&
    left.every((item, index) => item.id === right[index]?.id)
  );
}
