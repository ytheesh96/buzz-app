import { useListedChannel } from "../relay/listed-channel";
import { useRelayConnection } from "../relay/react";
import { TypingIndicator } from "../messages/TypingIndicator";
import {
  ConversationHost,
  type ConversationHostServices,
} from "./ConversationHost";

export type TypingIndicatorProps = {
  channelId: string;
  /** Omit for the channel conversation alone. */
  threadRootId?: string | undefined;
  agentPubkey: string;
};

/** Use the host's current session and its normal profile panel and Stop checks. */
export function EmbeddedTypingIndicator({
  host,
  channelId,
  threadRootId,
  agentPubkey,
}: TypingIndicatorProps & { host: ConversationHostServices }) {
  const { session, scope, status, generation } = useRelayConnection(host.relay);
  const channelName = useListedChannel(
    session.channels,
    channelId,
    (item) => item?.name ?? "",
  );
  if (
    status !== "ready" ||
    !scope ||
    !channelId ||
    !agentPubkey ||
    (threadRootId !== undefined && !threadRootId)
  )
    return null;
  return (
    <ConversationHost
      key={JSON.stringify([
        generation,
        scope,
        channelId,
        threadRootId,
        agentPubkey,
      ])}
      host={host}
      session={session}
      scope={scope}
      channelId={channelId}
      channelName={channelName}
      threadId={threadRootId}
    >
      {({ canOpenLink, onOpenLink }) => (
        <TypingIndicator
          session={session}
          channelId={channelId}
          threadRootId={threadRootId}
          raisedAgent={agentPubkey}
          audience="agents"
          canOpenActivity={canOpenLink}
          openActivity={onOpenLink}
        />
      )}
    </ConversationHost>
  );
}
