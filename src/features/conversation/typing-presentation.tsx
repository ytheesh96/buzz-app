import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { RelaySession } from "../relay/session";

type Replacement = Readonly<{
  session: RelaySession;
  channelId: string;
  threadRootId: string | undefined;
  pubkey: string;
  requestId?: string | undefined;
  /** A live bubble presents the request without claiming its recorded history. */
  liveBubble?: true | undefined;
  /** This mounted row is the agent's live working indicator, not only its
   * step details: the conversation must not show a second one. */
  presence?: boolean | undefined;
  /** The message whose row is that indicator. A conversation that names its
   * latest message skips its own cue only for an indicator on that message: a
   * row above newer messages can be mounted far out of view. */
  messageId?: string | undefined;
}>;
type Conversation = Readonly<{
  session: object;
  channelId: string;
  threadRootId: string | undefined;
}>;
function createPresentation() {
  const entries = new Map<symbol, Replacement>();
  const latest = new Map<symbol, Conversation & { messageId: string }>();
  const listeners = new Set<() => void>();
  let snapshot: readonly Replacement[] = [];
  const publish = () => {
    snapshot = [...entries.values()];
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** One publish per batch: every mounted row re-reads on each publish. */
    register(...values: Replacement[]) {
      const tokens = values.map((value) => {
        const token = Symbol();
        entries.set(token, value);
        return token;
      });
      publish();
      return () => {
        let removed = false;
        for (const token of tokens) removed = entries.delete(token) || removed;
        if (removed) publish();
      };
    },
    latestMessage: ({ session, channelId, threadRootId }: Conversation) =>
      [...latest.values()].find(
        (entry) =>
          entry.session === session &&
          entry.channelId === channelId &&
          entry.threadRootId === threadRootId,
      )?.messageId,
    nameLatestMessage(value: Conversation & { messageId: string }) {
      const token = Symbol();
      latest.set(token, value);
      publish();
      return () => {
        if (latest.delete(token)) publish();
      };
    },
  };
}
const Presentation = createContext<
  | {
      store: ReturnType<typeof createPresentation>;
      active: boolean;
    }
  | undefined
>(undefined);
const empty: readonly Replacement[] = [];
const noopSubscribe = () => () => {};

/** Mounted conversation presentation only; no data, timers, or plugin identity checks. */
export function TypingPresentation({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const [store] = useState(createPresentation);
  const value = useMemo(() => ({ store, active }), [store, active]);
  return (
    <Presentation.Provider value={value}>{children}</Presentation.Provider>
  );
}
export function useTypingReplacement(
  value: Replacement | undefined,
  enabled: boolean,
) {
  useReplacement(useContext(Presentation), value, enabled);
}
const ActivityPresentation = createContext<
  ReturnType<typeof createPresentation> | undefined
>(undefined);
export function ActivityIndicatorPresentation({
  children,
}: {
  children: ReactNode;
}) {
  const [store] = useState(createPresentation);
  return (
    <ActivityPresentation.Provider value={store}>
      {children}
    </ActivityPresentation.Provider>
  );
}
export function useActivityTypingReplacement(
  value: Replacement | undefined,
  enabled: boolean,
  participants?: readonly string[],
) {
  const store = useContext(ActivityPresentation);
  useReplacement(
    store ? { store, active: true } : undefined,
    value,
    enabled,
    participants,
  );
}
function useReplacement(
  context:
    | { store: ReturnType<typeof createPresentation>; active: boolean }
    | undefined,
  value: Replacement | undefined,
  enabled: boolean,
  participants?: readonly string[],
) {
  const store = context?.store;
  const active = context?.active;
  const {
    session,
    channelId,
    threadRootId,
    pubkey,
    requestId,
    presence,
    liveBubble,
    messageId,
  } = value ?? {};
  const participantKeys = (participants ?? (pubkey ? [pubkey] : [])).join(":");
  useLayoutEffect(() => {
    if (!active || !enabled || !session || !channelId || !participantKeys)
      return;
    return store?.register(
      ...participantKeys.split(":").map((pubkey) => ({
        session,
        channelId,
        threadRootId,
        pubkey,
        requestId,
        presence,
        liveBubble,
        messageId,
      })),
    );
  }, [
    store,
    active,
    enabled,
    session,
    channelId,
    threadRootId,
    participantKeys,
    requestId,
    presence,
    liveBubble,
    messageId,
  ]);
}
/** A timeline names its conversation's latest message, so the conversation's
 * other surfaces apply the same rule to a live bubble as its own cue does. */
export function useLatestMessageName(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  messageId: string | undefined,
) {
  const store = useContext(ActivityPresentation);
  useLayoutEffect(() => {
    if (!store || !messageId) return;
    return store.nameLatestMessage({
      session,
      channelId,
      threadRootId,
      messageId,
    });
  }, [store, session, channelId, threadRootId, messageId]);
}
/** The latest message a mounted timeline names for this conversation. Off,
 * it reads nothing and never re-renders on the store. */
export function useNamedLatestMessage(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  enabled = true,
) {
  const context = useContext(ActivityPresentation);
  const store = enabled ? context : undefined;
  const get = () => store?.latestMessage({ session, channelId, threadRootId });
  return useSyncExternalStore(store?.subscribe ?? noopSubscribe, get, get);
}
/** Agents whose step details a mounted row shows in this conversation. With
 * `latestMessageId`, a live bubble on any other message does not count. */
export function useReplacedTypers(
  session: object | undefined,
  channelId: string,
  threadRootId: string | undefined,
  latestMessageId?: string,
) {
  return useScopedReplacements(
    session,
    channelId,
    threadRootId,
    false,
    latestMessageId,
  );
}
/** Agents whose live working indicator a mounted row shows in this
 * conversation. With `latestMessageId`, an indicator on any other message
 * does not count. */
export function usePresentedAgents(
  session: object | undefined,
  channelId: string,
  threadRootId: string | undefined,
  latestMessageId?: string,
) {
  return useScopedReplacements(
    session,
    channelId,
    threadRootId,
    true,
    latestMessageId,
  );
}
function useScopedReplacements(
  session: object | undefined,
  channelId: string,
  threadRootId: string | undefined,
  presenceOnly: boolean,
  latestMessageId?: string,
) {
  const context = useContext(Presentation);
  const activityStore = useContext(ActivityPresentation);
  const store = context?.store;
  const active = context?.active;
  // Select this conversation's keys: unrelated registrations must not
  // re-render every mounted row.
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = [
        store?.subscribe(listener),
        activityStore?.subscribe(listener),
      ];
      return () => {
        for (const stop of stops) stop?.();
      };
    },
    [store, activityStore],
  );
  const getKey = () =>
    keysOf(
      [
        ...(active ? (store?.snapshot() ?? empty) : empty),
        ...(activityStore?.snapshot() ?? empty),
      ],
      (entry) =>
        !entry.requestId &&
        (!presenceOnly || !!entry.presence) &&
        (!latestMessageId ||
          !entry.messageId ||
          entry.messageId === latestMessageId) &&
        entry.session === session &&
        entry.channelId === channelId &&
        entry.threadRootId === threadRootId,
    );
  const key = useSyncExternalStore(subscribe, getKey, emptyKey);
  return useMemo(() => keySet(key), [key]);
}
const emptyKey = () => "";
const keysOf = (
  entries: readonly Replacement[],
  matches: (entry: Replacement) => boolean,
) =>
  [...new Set(entries.filter(matches).map((entry) => entry.pubkey))].join(":");
const keySet = (key: string): ReadonlySet<string> =>
  new Set(key ? key.split(":") : []);

/** Requests whose live work a mounted row presents in this channel, as
 * `agent\nrequestId` keys: the conversation's cue skips only covered work.
 * A live bubble in this conversation covers its request only while its message
 * is latest. Recorded history and bubbles in other threads keep their own
 * presentation rules; this timeline does not name those threads' latest rows. */
export function usePresentedRequests(
  session: object | undefined,
  channelId: string,
  threadRootId?: string,
  latestMessageId?: string,
) {
  const store = useContext(ActivityPresentation);
  const getKey = () =>
    [
      ...new Set(
        (store?.snapshot() ?? empty)
          .filter(
            (entry) =>
              !!entry.presence &&
              !!entry.requestId &&
              (!entry.liveBubble ||
                entry.threadRootId !== threadRootId ||
                !latestMessageId ||
                !entry.messageId ||
                entry.messageId === latestMessageId) &&
              entry.session === session &&
              entry.channelId === channelId,
          )
          .map((entry) => `${entry.pubkey}\n${entry.requestId}`),
      ),
    ].join("\t");
  const key = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    getKey,
    emptyKey,
  );
  return useMemo(
    (): ReadonlySet<string> => new Set(key ? key.split("\t") : []),
    [key],
  );
}

/** Recorded history owns request controls only while that history is mounted. */
export function useRecordedActivityAgents(
  session: object,
  channelId: string,
  requestId: string | undefined,
) {
  const store = useContext(ActivityPresentation);
  const getKey = () =>
    keysOf(
      store?.snapshot() ?? empty,
      (entry) =>
        entry.session === session &&
        entry.channelId === channelId &&
        !entry.liveBubble &&
        !!requestId &&
        entry.requestId === requestId,
    );
  const key = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    getKey,
    emptyKey,
  );
  return useMemo(() => keySet(key), [key]);
}
