import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import { ChatCircleIcon } from "../../shared/design-system/icons/index";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import { MessageEditScope } from "../messages/MessageEditScope";
import {
  type ComposerHandle,
  ComposerScopeProvider,
  useComposerScope,
} from "../messages/composer-overlay";
import type { ThreadPanelProps } from "../messages/ThreadPanel";
import { messageViewKey } from "../messages/view-key";
import { useChannelWindow } from "../relay/react";
import { useListedChannel } from "../relay/listed-channel";
import {
  ConversationChannel,
  ConversationComposer,
  ConversationThread,
  ConversationTimeline,
  useConversation,
} from "./Conversation";
import styles from "./EmbeddedChat.module.css";
import type {
  ConversationHostServices,
  ConversationInteractions,
} from "./ConversationHost";

/** The host owns conversation behavior; the page owns its subject and placement. */
export type EmbeddedThreadProps = Pick<
  ThreadPanelProps,
  "session" | "scope" | "channelId" | "channelName" | "messageId"
>;
/** One channel's host behavior for a page's own rows and composer, without a visit. */
export type EmbeddedConversationProps = Pick<
  ThreadPanelProps,
  "session" | "scope" | "channelId"
> & {
  channelName?: string | undefined;
  /** The thread a card shows; panels opened from it stay in that thread. */
  threadId?: string | undefined;
  children(interactions: ConversationInteractions): ReactNode;
};
type Hosted = {
  host: ConversationHostServices;
  extensions: NonNullable<ThreadPanelProps["extensions"]>;
};

/** Channel visits and recovery span threads; overlays belong to one thread. */
export function EmbeddedThread({
  messageId,
  ...props
}: EmbeddedThreadProps & Hosted) {
  return (
    <HostedChannel {...props} threadId={messageId}>
      <ConversationThread messageId={messageId} />
    </HostedChannel>
  );
}

export type EmbeddedChatProps = Omit<EmbeddedThreadProps, "messageId"> & {
  /** Show this thread's replies and reply in it; absent, the channel's top
   * level, where the composer posts top-level messages. */
  threadRootId?: string | undefined;
  /** The top-level composer's accessible name. */
  label?: string | undefined;
};

/** One conversation in a narrow pane, such as a viewer's side pane: its
 * latest messages above its composer. Sending posts exactly where the pane
 * shows: in `threadRootId`'s thread, or at the channel's top level. */
export function EmbeddedChat({
  threadRootId,
  label,
  ...props
}: EmbeddedChatProps & Hosted) {
  if (threadRootId)
    return <EmbeddedThread {...props} messageId={threadRootId} />;
  return (
    <HostedChannel {...props} active={false}>
      <TopLevelChat label={label} />
    </HostedChannel>
  );
}

function TopLevelChat({ label }: { label?: string | undefined }) {
  const { session, channelId, channelName } = useConversation();
  const channelWindow = useChannelWindow(session.channels, channelId);
  useEffect(() => {
    if (channelWindow.status === "idle") session.channels.ensure(channelId);
  }, [session, channelId, channelWindow.status]);
  return (
    <MessageEditScope>
      <div className={styles.chat}>
        <div className={styles.history} data-reading-surface="">
          {!!channelWindow.rows.length && (
            <ConversationTimeline window={channelWindow} transient />
          )}
          {channelWindow.status === "error" || channelWindow.error ? (
            <div className={styles.note}>
              <p role="alert" className="text-body-sm">
                {channelWindow.error ?? "Could not load conversation."}
              </p>
              <Button
                size="sm"
                onClick={() => session.channels.refresh?.(channelId)}
              >
                Retry conversation
              </Button>
            </div>
          ) : (
            !channelWindow.rows.length &&
            (channelWindow.status === "ready" ? (
              <EmptyState
                icon={<ChatCircleIcon />}
                title="No messages yet"
                description="Start the conversation below."
              />
            ) : (
              <LoadingRegion pending label="Loading conversation…">
                {null}
              </LoadingRegion>
            ))
          )}
        </div>
        <ConversationComposer label={label ?? `Message ${channelName}`} />
      </div>
    </MessageEditScope>
  );
}

/** Rows and composer act as in Channels; nothing marks the channel read or follows it. */
export function EmbeddedConversation({
  children,
  ...props
}: EmbeddedConversationProps & Hosted) {
  return (
    <HostedChannel {...props} active={false}>
      <Interactions>{children}</Interactions>
    </HostedChannel>
  );
}

// Only ui.Conversation offers its dock to a plugin's ui.Composer. A host
// channel or a thread nested between them owns its own dock.
const EmbeddedComposerHandle = createContext<ComposerHandle | undefined>(
  undefined,
);

export function PluginComposerScope({ children }: { children: ReactNode }) {
  const view = useComposerScope();
  const embeddedHandle = useContext(EmbeddedComposerHandle);
  if (!view || view.handle === embeddedHandle) return children;
  return (
    <ComposerScopeProvider local shown={view.shown}>
      {children}
    </ComposerScopeProvider>
  );
}

function Interactions({
  children,
}: Pick<EmbeddedConversationProps, "children">) {
  const { onOpenLink, canOpenLink, onOpenMediaReview } = useConversation();
  const handle = useComposerScope()?.handle;
  return (
    <EmbeddedComposerHandle.Provider value={handle}>
      {children({ onOpenLink, canOpenLink, onOpenMediaReview })}
    </EmbeddedComposerHandle.Provider>
  );
}

function HostedChannel({
  session,
  scope,
  channelId,
  channelName,
  threadId,
  active,
  host,
  extensions,
  children,
}: Omit<EmbeddedConversationProps, "children"> &
  Hosted & { active?: false; children: ReactNode }) {
  // Every message replaces the channel list; select only the facts shown so
  // traffic elsewhere leaves the hosted conversation alone.
  const name = useListedChannel(
    session.channels,
    channelId,
    (item) => channelName ?? item?.name ?? "",
  );
  const channelType = useListedChannel(
    session.channels,
    channelId,
    (item) => item?.channelType,
  );
  const creator = useListedChannel(
    session.channels,
    channelId,
    (item) => item?.creator,
  );
  const channel = useMemo(
    () => ({ id: channelId, name, channelType, creator }),
    [channelId, name, channelType, creator],
  );
  return (
    <ConversationChannel
      key={messageViewKey(session, scope, channelId)}
      session={session}
      scope={scope}
      extensions={extensions}
      host={host}
      threadId={threadId}
      active={active}
      channel={channel}
    >
      {children}
    </ConversationChannel>
  );
}
