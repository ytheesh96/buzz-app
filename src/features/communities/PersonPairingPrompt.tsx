import { useEffect, useRef, useSyncExternalStore } from "react";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { useRelayConnection } from "../relay/react";
import type { RelayData } from "../relay/service";
import type { RelaySession } from "../relay/session";
import {
  admitPersonPairing,
  allowPersonPairing,
  communityHost,
  type DeviceWord,
  deviceWord,
  dismissPersonPairing,
  dismissPersonPairingOffer,
  notNowPersonPairing,
  parsePersonPairingMessage,
  personPairing,
  personPairingBody,
  personPairingTitle,
  reopenPersonPairing,
  retryPersonPairing,
} from "./person-pairing";
import { openQuestion } from "./open-question";
import { invitePairing, runInvitePairing } from "./invite-pairing";
import { readRoster, type Role } from "./roster";

/** How far back the startup scan looks: a person offer lives 24 hours. */
const SCAN_SECS = 24 * 60 * 60;
const SCAN_DMS = 8;
/** A second click this soon after Dismiss is still aimed at the old notice. */
const NOTICE_SETTLE_MS = 600;

/**
 * The popup a community member gets when the community's owner sends this
 * device a private link offer (person-pairing.ts), the Connected
 * confirmation, and the small notice that keeps an offer put off with Not
 * now within reach until it expires or is dismissed.
 */
export function PersonPairingPrompt({
  word = deviceWord(),
}: {
  word?: DeviceWord;
}) {
  const { current, later } = useSyncExternalStore(
    personPairing.subscribe,
    personPairing.snapshot,
  );
  // A machine invite's popup is open: the notice shows once it closes.
  const otherOpen = !!useSyncExternalStore(
    openQuestion.subscribe,
    openQuestion.holder,
  );
  const notNow = useRef<HTMLButtonElement>(null);
  const dismissedAt = useRef(Number.NEGATIVE_INFINITY);
  const waiting = later[0];
  const settled = (at: number) => at - dismissedAt.current > NOTICE_SETTLE_MS;
  const notice = !current && !otherOpen && waiting && (
    <aside
      key={waiting.offer.offer}
      aria-label="Private link offer"
      className="fixed right-4 bottom-4 z-40 grid w-76 max-w-[calc(100vw-2rem)] gap-1 rounded-[var(--radius-control)] border border-[var(--border-standard)] bg-[var(--surface-popover)] p-4 shadow-[var(--shadow-card)]"
      data-testid="person-pairing-notice"
    >
      <p className="m-0 text-label-sm">Private link offer</p>
      <p className="m-0 text-body-sm break-words text-subtle">
        {`For this ${word}, from the owner of ${communityHost(waiting.community)}.`}
      </p>
      <div className="mt-2 flex justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          onClick={({ timeStamp }) => {
            if (!settled(timeStamp)) return;
            dismissedAt.current = timeStamp;
            dismissPersonPairingOffer(waiting.offer.offer);
          }}
        >
          Dismiss
        </Button>
        <Button
          size="sm"
          variant="prominent"
          onClick={({ timeStamp }) => {
            if (settled(timeStamp)) reopenPersonPairing(waiting.offer.offer);
          }}
        >
          Review
        </Button>
      </div>
    </aside>
  );
  if (!current) return notice || null;
  const { entry } = current;
  // A popup of its own for each phase and offer, so a focused button is never
  // reused for another question and focus starts over.
  const popup = `${current.phase}:${entry.offer.offer}`;
  if (current.phase === "ask")
    return (
      <AlertDialog
        key={popup}
        title={personPairingTitle(entry.community)}
        description={personPairingBody(entry.senderName, word)}
        // It opens over whatever the person is doing: a stray Enter must
        // not agree, so focus starts on Not now.
        initialFocus={notNow}
        onClose={notNowPersonPairing}
        actions={
          <>
            <Button ref={notNow} onClick={notNowPersonPairing}>
              Not now
            </Button>
            <Button
              variant="prominent"
              onClick={() => void allowPersonPairing()}
            >
              Allow
            </Button>
          </>
        }
      />
    );
  if (current.phase === "pairing")
    return (
      <AlertDialog
        key={popup}
        title={personPairingTitle(entry.community)}
        description="Connecting…"
        pending
        onClose={() => undefined}
        actions={
          <Button variant="prominent" loading disabled>
            Allow
          </Button>
        }
      />
    );
  if (current.phase === "connected")
    return (
      <AlertDialog
        key={popup}
        title="Connected"
        description={`This ${word} now uses the community's private link.`}
        onClose={dismissPersonPairing}
        actions={
          <Button variant="prominent" onClick={dismissPersonPairing}>
            Done
          </Button>
        }
      />
    );
  return (
    <AlertDialog
      key={popup}
      title="Couldn't connect"
      description={current.reason}
      onClose={dismissPersonPairing}
      actions={
        current.retry ? (
          <>
            <Button onClick={dismissPersonPairing}>Close</Button>
            <Button
              variant="prominent"
              onClick={() => void retryPersonPairing()}
            >
              Try again
            </Button>
          </>
        ) : (
          <Button variant="prominent" onClick={dismissPersonPairing}>
            Close
          </Button>
        )
      }
    />
  );
}

type DmChannel = {
  id: string;
  channelType?: string;
  archived?: boolean;
  participants?: readonly unknown[];
  lastActivityAt?: number;
};

const oneToOneDm = (channel: DmChannel | undefined) =>
  !!channel &&
  channel.channelType === "dm" &&
  !channel.archived &&
  Array.isArray(channel.participants) &&
  channel.participants.length === 1;

/**
 * Watches the active community's 1:1 DMs for person offers: live messages,
 * and once per session the last day of the most recent DMs (an offer sent
 * while this app was closed). The checks live in admitPersonPairing.
 */
export function usePersonPairingListener(
  session: RelaySession | undefined,
  viewer: string | undefined,
  community: string | undefined,
) {
  useEffect(() => {
    if (!session || !viewer || !community) return;
    let disposed = false;
    let roster: Promise<Map<string, Role>> | undefined;
    const role = async (pubkey: string) => {
      roster ??= readRoster(session).then(
        (members) => new Map((members ?? []).map((m) => [m.pubkey, m.role])),
        () => {
          roster = undefined;
          return new Map<string, Role>();
        },
      );
      return (await roster).get(pubkey);
    };
    const name = (pubkey: string) =>
      session.profiles.snapshot().get(pubkey)?.name ?? "";
    const channelOf = (id: string) => {
      const list = session.channels.list();
      return list.status === "ready"
        ? (list.channels as readonly DmChannel[]).find((c) => c.id === id)
        : undefined;
    };
    const look = (
      channelId: string,
      messageId: string,
      authorId: string,
      content: string,
    ) => {
      if (disposed || !parsePersonPairingMessage(content)) return;
      if (!oneToOneDm(channelOf(channelId))) return;
      void session.profiles.ensure([authorId], "background").catch(() => {});
      void admitPersonPairing({
        messageId,
        authorId,
        content,
        community,
        viewer,
        role,
        name,
      });
    };
    const stopIncoming = session.subscribeIncoming((messages) => {
      for (const m of messages)
        look(m.channelId, m.messageId, m.authorId, m.previewContent);
    });
    // Once per session: offers that arrived while this app was closed.
    const scanned = new Set<string>();
    const stops = new Set<() => void>();
    const scanWindow = (channelId: string) => {
      if (scanned.has(channelId)) return;
      scanned.add(channelId);
      const inspect = () => {
        const win = session.channels.window(channelId);
        if (!win || win.status === "idle" || win.status === "loading")
          return false;
        if (win.status === "ready")
          for (const row of win.rows as readonly {
            id?: string;
            authorId?: string;
            content?: string;
          }[])
            if (row?.id && row.authorId && typeof row.content === "string")
              look(channelId, row.id, row.authorId, row.content);
        return true;
      };
      session.channels.ensure?.(channelId);
      if (inspect()) return;
      const stop = session.channels.subscribeWindow?.(channelId, () => {
        if (inspect()) {
          stop?.();
          stops.delete(cleanup);
        }
      });
      const cleanup = () => stop?.();
      stops.add(cleanup);
    };
    const scan = () => {
      if (disposed) return;
      const list = session.channels.list();
      if (list.status !== "ready") return;
      const since = Math.floor(Date.now() / 1000) - SCAN_SECS;
      for (const dm of (list.channels as readonly DmChannel[])
        .filter((c) => oneToOneDm(c) && (c.lastActivityAt ?? 0) >= since)
        .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
        .slice(0, SCAN_DMS))
        scanWindow(dm.id);
    };
    const stopList = session.channels.subscribeList?.(scan);
    session.channels.ensureList?.();
    scan();
    return () => {
      disposed = true;
      stopIncoming();
      stopList?.();
      for (const stop of stops) stop();
    };
  }, [session, viewer, community]);
}

/**
 * Once this account has joined a community through an invite that pairs
 * (invite-pairing.ts), pairs the device with the community's private link,
 * silently.
 */
export function useInvitePairing(
  session: RelaySession | undefined,
  viewer: string | undefined,
  community: string | undefined,
) {
  const held = useSyncExternalStore(
    invitePairing.subscribe,
    () => !!community && invitePairing.holds(community),
  );
  useEffect(() => {
    if (!held || !session || !viewer || !community) return;
    void session.profiles.ensure([viewer], "background").catch(() => {});
    const name = session.profiles.snapshot().get(viewer)?.name ?? "";
    void runInvitePairing(session, viewer, community, name);
  }, [session, viewer, community, held]);
}

/** Mounted once in the app: listens on the active community. */
export function PersonPairingListener({ relay }: { relay: RelayData }) {
  const connection = useRelayConnection(relay);
  const ready = connection.status === "ready";
  const session = ready ? connection.session : undefined;
  const viewer = ready ? connection.viewer : undefined;
  const origin = ready ? connection.origin : undefined;
  usePersonPairingListener(session, viewer, origin);
  useInvitePairing(session, viewer, origin);
  return null;
}
