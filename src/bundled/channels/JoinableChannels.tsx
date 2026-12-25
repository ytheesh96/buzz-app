import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { channelIcon } from "../../features/channels/channel-icon";
import { ChannelLifecycleUnconfirmed } from "../../features/relay/channel-lifecycle";
import type {
  ChannelList,
  ChannelSummary,
} from "../../features/relay/contracts";
import { useRecovery } from "../../features/relay/RecoveryNotice";
import type { RelaySession } from "../../features/relay/session";
import { Button } from "../../shared/design-system/ui/Button";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { FIRST_CHANNEL_NAME } from "./first-channel";

const FIRST = 6;
const MORE = 24;
const none: ReturnType<NonNullable<RelaySession["channels"]["openDirectory"]>> =
  [];

/** Whether the viewer has no channel or direct message to open. Solo chats,
 * huddle rooms and archived channels don't count; a channel whose details
 * haven't arrived does, and a partial roster can't tell. */
const inNoChannel = (list: ChannelList) =>
  list.status === "ready" &&
  list.coverage !== "partial" &&
  list.channels.every(
    ({ channelType, huddle, archived }) =>
      channelType === "solo" || huddle || archived,
  );

/** Only what a person reads and writes in. A type the directory can't name
 * (NIP-CL system channels hold app data) never lists, so never offer it. */
const joinable = ({
  archived,
  channelType,
}: Pick<ChannelSummary, "archived" | "channelType">) =>
  !archived && (channelType === "stream" || channelType === "forum");

/** The community's default channels first: those the relay joins new members
 * to, or `general` while none is flagged. The rest keep their order. */
function defaultFirst<T extends Pick<ChannelSummary, "autoJoin" | "name">>(
  channels: readonly T[],
) {
  const flagged = channels.some(({ autoJoin }) => autoJoin);
  const rank = ({ autoJoin, name }: T) =>
    (flagged ? autoJoin : name === FIRST_CHANNEL_NAME) ? 0 : 1;
  return [...channels].sort((a, b) => rank(a) - rank(b));
}

/** The empty Messages page. Someone in no channel gets the open channels they
 * can join, the ones they left included; the relay is asked only then. */
export function JoinableChannels({
  session,
  list,
  onJoin,
  onJoined,
}: {
  session: RelaySession;
  list: ChannelList;
  /** A join started; its channel can open before the join settles. */
  onJoin(channelId: string): void;
  /** The join settled and this page still shows. */
  onJoined(channelId: string): void;
}) {
  const { channels, channelLifecycle } = session;
  const [joining, setJoining] = useState<string>();
  const offered =
    (!!joining || inNoChannel(list)) &&
    !!channels.readDirectory &&
    channelLifecycle.available;
  const directory = useSyncExternalStore(
    channels.subscribeDirectory ?? noSubscription,
    () => channels.browseDirectory?.() ?? none,
  );
  const complete = useSyncExternalStore(
    channels.subscribeDirectory ?? noSubscription,
    () => channels.directoryComplete?.() ?? false,
  );
  const { recovering } = useRecovery(session.recovery);
  const [attempt, setAttempt] = useState(0);
  const [unread, setUnread] = useState(false);
  useEffect(() => {
    // The store shares one read and keeps it a while, so asking again when it
    // completes costs nothing; an access change empties it, which asks anew.
    void [attempt, complete];
    if (!offered || recovering) return;
    let current = true;
    setUnread(false);
    channels.readDirectory?.().catch(() => {
      if (current) setUnread(true);
    });
    return () => {
      current = false;
    };
  }, [offered, complete, recovering, attempt, channels]);
  const [failures, setFailures] = useState<ReadonlyMap<string, Failure>>(
    new Map(),
  );
  const [shown, setShown] = useState(FIRST);
  const rows = useRef<HTMLDivElement>(null);
  // Show more can leave with its last rows; the first new one takes focus.
  const focusRow = useRef<number>(undefined);
  useEffect(() => {
    if (focusRow.current === undefined) return;
    rows.current?.querySelectorAll("button")[focusRow.current]?.focus();
    focusRow.current = undefined;
  });
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Until the viewer's own channels are known, neither text would be sure.
  if (list.status === "idle" || list.status === "loading") return null;
  if (!offered) return "Select a channel to read it.";
  const joined = new Set(list.channels.map(({ id }) => id));
  const open = defaultFirst(
    directory.filter(
      (channel) =>
        channel.id === joining ||
        (joinable(channel) && !joined.has(channel.id)),
    ),
  );
  const join = async (id: string) => {
    setJoining(id);
    setFailures((prior) => {
      const next = new Map(prior);
      next.delete(id);
      return next;
    });
    onJoin(id);
    try {
      // The directory's copy can be old: the channel may be gone by now.
      await channels.resolve?.([id]);
      const now = channels.get?.(id);
      if (!now || !joinable(now)) throw new ChannelGone();
      await channelLifecycle.run("join", id);
      if (mounted.current) onJoined(id);
    } catch (error) {
      if (!mounted.current) return;
      setFailures((prior) =>
        new Map(prior).set(
          id,
          error instanceof ChannelGone
            ? "gone"
            : error instanceof ChannelLifecycleUnconfirmed
              ? "unconfirmed"
              : "failed",
        ),
      );
    } finally {
      if (mounted.current) setJoining(undefined);
    }
  };
  if (!open.length)
    return unread ? (
      <Message
        title="Couldn’t load the channels you can join"
        text="Check your connection, then try again."
        alert
      >
        <Button size="sm" onClick={() => setAttempt((value) => value + 1)}>
          Try again
        </Button>
      </Message>
    ) : complete ? (
      <Message
        title="No channels to join yet"
        text="Create one with +, or ask someone to add you to theirs."
      />
    ) : (
      <LoadingRegion pending label="Looking for channels you can join…">
        {null}
      </LoadingRegion>
    );
  return (
    <section
      className="flex max-w-xl flex-col gap-4"
      aria-labelledby="joinable-channels-title"
    >
      <div>
        <h2
          id="joinable-channels-title"
          className="m-0 text-label text-standard"
        >
          Channels you can join
        </h2>
        <p className="m-0 mt-1 text-body-sm text-subtle">
          Search finds more, and + creates one.
        </p>
      </div>
      <div ref={rows}>
        <SettingsGroup>
          {open.slice(0, shown).map((channel) => {
            const { id, name, description } = channel;
            const Icon = channelIcon(channel);
            const failure = failures.get(id);
            return (
              <PreferenceRow
                key={id}
                icon={<Icon size={16} />}
                title={<span className="line-clamp-2 break-words">{name}</span>}
                subtitle={
                  description && (
                    <span className="line-clamp-2 break-words">
                      {description}
                    </span>
                  )
                }
                feedback={
                  failure && (
                    <p role="alert" className="m-0 text-body-sm text-danger">
                      {failureText[failure]}
                    </p>
                  )
                }
                trailing={
                  <Button
                    size="sm"
                    aria-label={`Join ${name}`}
                    loading={joining === id}
                    disabled={
                      failure === "gone" || (!!joining && joining !== id)
                    }
                    focusableWhenDisabled
                    onClick={() => void join(id)}
                  >
                    Join
                  </Button>
                }
              />
            );
          })}
        </SettingsGroup>
      </div>
      {open.length > shown && (
        <div>
          <Button
            size="sm"
            onClick={() => {
              focusRow.current = shown;
              setShown((count) => count + MORE);
            }}
          >
            Show more
          </Button>
        </div>
      )}
    </section>
  );
}

type Failure = "gone" | "unconfirmed" | "failed";
const failureText: Record<Failure, string> = {
  gone: "This channel can’t be joined any more.",
  unconfirmed:
    "You may have joined, but it isn’t confirmed yet. Try again to check.",
  failed: "Couldn’t join this channel. Try again.",
};
class ChannelGone extends Error {}

function Message({
  title,
  text,
  alert = false,
  children,
}: {
  title: string;
  text: string;
  alert?: boolean;
  children?: ReactNode;
}) {
  return (
    <section className="flex max-w-xl flex-col items-start gap-4">
      <div role={alert ? "alert" : undefined}>
        <h2 className="m-0 text-label text-standard">{title}</h2>
        <p className="m-0 mt-1 text-body-sm text-subtle">{text}</p>
      </div>
      {children}
    </section>
  );
}

const noSubscription = () => () => {};
