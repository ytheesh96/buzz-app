// A remote agent's stored sessions, as local agent types show theirs: the
// conversation it was opened from, recent ones, and one session's transcript,
// read only when it opens.
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button as BaseButton } from "@base-ui/react/button";
import inlineStyles from "../../../shared/InlineReference.module.css";
import { CONVERSATION_LIMIT } from "../../../features/agents/activity-transcript";
import { AgentConversations } from "../../../features/agents/AgentConversations";
import { useOpenedSession } from "../../../features/agents/OpenedConversation";
import type { AgentViewProps } from "../../../features/agents/service";
import { TranscriptPanel } from "../../../features/agents/TranscriptPanel";
import type { ChannelLabel } from "../../../features/channels/channel-icon";
import type { AgentClient, AgentSession } from "../agents/client";
import type { AgentActivity } from "./Activity";
import { readSession, type SessionList } from "./history";

export type ListedSessions = Promise<
  Extract<SessionList, { status: "loaded" }>
>;
type Row = AgentSession &
  Partial<ChannelLabel> &
  Readonly<{ key: string; root?: string; at: number }>;
type Place = Readonly<{ channelId: string; root?: string }>;

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const noTurns: ReturnType<AgentActivity["snapshot"]>["turns"] = [];
const quiet = () => () => {};

function useSettled<T>(promise: Promise<T>) {
  const [settled, setSettled] = useState<{
    promise: Promise<T>;
    value?: T;
    error?: string;
  }>();
  useEffect(() => {
    let live = true;
    promise.then(
      (value) => live && setSettled({ promise, value }),
      (error: unknown) =>
        live && setSettled({ promise, error: message(error) }),
    );
    return () => {
      live = false;
    };
  }, [promise]);
  return settled?.promise === promise ? settled : undefined;
}

export function StoredActivity({
  agent,
  conversation,
  initialTranscript,
  close,
  openConversation,
  client,
  listed,
  activity,
  channelLabel,
  name,
}: {
  agent: AgentViewProps["agent"];
  conversation?: AgentViewProps["conversation"];
  initialTranscript?: AgentViewProps["initialTranscript"];
  close?: AgentViewProps["close"];
  openConversation?: AgentViewProps["openConversation"];
  client: AgentClient;
  /** The agent's sessions, read once when the tab opens. */
  listed: ListedSessions;
  activity: AgentActivity | undefined;
  channelLabel: (channelId: string) => ChannelLabel | undefined;
  name: (pubkey: string) => string | undefined;
}) {
  const settled = useSettled(listed);
  const row = (session: AgentSession): Row => ({
    ...session,
    ...channelLabel(session.channelId),
    key: session.sessionId,
    ...(session.threadRootId ? { root: session.threadRootId } : {}),
    at: session.updatedAt,
  });
  const rows = settled?.value?.sessions.map(row) ?? [];
  // The opened conversation's session may be older than the listed page.
  // Builderlab answers with its thread's session, else its channel's.
  const find = async (place: Place, signal: AbortSignal) => {
    const { agentId, sessions: page } = await listed;
    const listedHere = page.find(
      (session) =>
        session.channelId === place.channelId &&
        session.threadRootId === place.root,
    );
    if (listedHere) return row(listedHere);
    if (!agentId) return undefined;
    const { sessions } = await client.sessions(agentId, signal, {
      community: agent.relay,
      channelId: place.channelId,
      threadRootId: place.root,
    });
    const [found] = sessions;
    return found && row(found);
  };
  const opened = useOpenedSession(rows, conversation, find, channelLabel);
  const turns = useSyncExternalStore(
    activity?.subscribe ?? quiet,
    () => activity?.snapshot().turns ?? noTurns,
  );
  // Live turns name their session; older frames only their conversation.
  const working = (session: Row) =>
    turns.some(
      (turn) =>
        turn.agent === agent.pubkey &&
        turn.state === "working" &&
        (turn.sessionId
          ? turn.sessionId === session.sessionId
          : turn.channelId === session.channelId &&
            (turn.threadRootId || undefined) === session.root),
    );
  const others = rows.filter((item) => item.key !== opened.session?.key);
  const older =
    settled?.value?.more === true || others.length > CONVERSATION_LIMIT;
  const conversationLink = (item: Row) =>
    openConversation && (
      // An inline link wraps in a narrow pane at large text sizes.
      <p className="m-0 text-body-sm text-secondary">
        <BaseButton
          data-buzz-ui=""
          className={inlineStyles.link}
          onClick={() => openConversation(item.channelId, item.root)}
        >
          {item.root ? "Open this thread" : "Open this conversation"}
        </BaseButton>
      </p>
    );
  return (
    <AgentConversations
      harness="Builderlab"
      conversation={conversation}
      initialTranscript={initialTranscript}
      close={close}
      opened={opened}
      rows={rows}
      status={(session) => (working(session) ? "Working" : undefined)}
      pending={
        !settled ? (
          <p role="status" className="m-0 text-body-sm text-subtle">
            Loading conversations…
          </p>
        ) : (
          settled.error !== undefined && (
            <p role="alert" className="m-0 text-body-sm">
              Could not list conversations: {settled.error}
            </p>
          )
        )
      }
      empty={
        older
          ? "No recent conversations found. Older ones aren't shown."
          : "No other conversations stored yet."
      }
      note={
        older &&
        others.length > 0 && (
          <p className="m-0 text-body-sm text-subtle">
            Older conversations aren't shown.
          </p>
        )
      }
      transcript={(session) => (
        <TranscriptPanel
          key={session.key}
          agent={agent}
          read={(signal) => readSession(client, session, signal, name)}
          readKey={session.sessionId}
          working={working(session)}
          // Each read sends the whole session, so a running turn reads
          // again only when it ends.
          refreshWhileWorking={false}
          reading="Reading the stored session…"
          failed="Could not read the stored session"
          missing={
            <>
              {conversationLink(session)}
              <p className="m-0 text-body-sm text-subtle">
                Builderlab has no stored transcript for this conversation. It
                may have ended or been removed.
              </p>
            </>
          }
          notes={(transcript) => (
            <>
              {conversationLink(session)}
              {transcript.more && (
                <p className="m-0 text-body-sm text-subtle">
                  Showing the latest {transcript.turns.length} turns.
                </p>
              )}
            </>
          )}
        />
      )}
    />
  );
}
