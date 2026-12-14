// Passive 1:1 DM guest invites (recipient side): invite parsing/validation,
// saved accept/decline decisions, the automatic Accept & Connect overlay and
// the inline DM card. Sending them is invite-send.js's.

import {
  addRemoteMachine,
  remoteMachinesSnapshot,
  updateRemoteMachine,
} from "../../features/agents/remote-machines";
import { irohEndpointNodeId } from "../../features/communities/invite-iroh-route";

export const INVITE_FENCE = "buzz-host-invite";
export const INVITE_STATE_KEY = "local.buzz-host.invite-state.v1";
export const INVITE_MAX_AGE_SECS = 7 * 24 * 60 * 60;

export const HEX64 = /^[0-9a-f]{64}$/i;
export const TOKEN_RE = /^bhg_[0-9a-fA-F]{16,}$/;
const FENCE_RE = /```buzz-host-invite[ \t]*\r?\n([\s\S]*?)\r?\n```/;
const MAX_STORED_DECISIONS = 100;

const decisionListeners = new Set();

function notifyDecisionListeners() {
  for (const fn of [...decisionListeners]) {
    try {
      fn();
    } catch {}
  }
}

export function subscribeInviteDecisions(listener) {
  decisionListeners.add(listener);
  return () => decisionListeners.delete(listener);
}

function readDecisionMap() {
  try {
    const raw = localStorage.getItem(INVITE_STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function writeDecisionMap(map) {
  try {
    const entries = Object.entries(map)
      .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
      .slice(0, MAX_STORED_DECISIONS);
    localStorage.setItem(
      INVITE_STATE_KEY,
      JSON.stringify(Object.fromEntries(entries)),
    );
  } catch {}
}

export function getInviteDecision(messageId) {
  if (!messageId) return undefined;
  const entry = readDecisionMap()[messageId];
  const status = typeof entry === "string" ? entry : entry?.status;
  return status === "accepted" || status === "declined" ? status : undefined;
}

export function setInviteDecision(messageId, status) {
  if (!messageId || (status !== "accepted" && status !== "declined")) return;
  const map = readDecisionMap();
  map[messageId] = { status, at: Date.now() };
  writeDecisionMap(map);
  notifyDecisionListeners();
}

export function extractHost(url) {
  try {
    const parsed = new URL(String(url ?? "").trim());
    if (parsed.protocol !== "wss:") return "";
    return parsed.host;
  } catch {
    return "";
  }
}

export function normalizeWsUrl(raw) {
  const clean = String(raw ?? "")
    .trim()
    .replace(/#.*$/, "");
  if (!clean) return "";
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "wss:") return "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * The invite's optional `routes` ([{type:"iroh", endpointAddr}, {type:"wss",
 * url}], best first) as machine routes: the first well-formed iroh route, then
 * `url` as the wss route. Empty without a usable iroh route, so an invite
 * without one (or an old one) reads exactly as before. A malformed route is
 * dropped, never the invite.
 */
export function parseInviteRoutes(raw, url) {
  if (!Array.isArray(raw)) return [];
  for (const route of raw.slice(0, 8)) {
    if (!route || typeof route !== "object" || route.type !== "iroh") continue;
    const endpointAddr =
      typeof route.endpointAddr === "string" ? route.endpointAddr.trim() : "";
    const nodeId = irohEndpointNodeId(endpointAddr);
    if (!nodeId) continue;
    // A stated node id must be the one the address carries.
    if (
      route.nodeId !== undefined &&
      String(route.nodeId).trim().toLowerCase() !== nodeId
    )
      continue;
    return [
      { type: "iroh", nodeId, endpointAddr },
      { type: "wss", url },
    ];
  }
  return [];
}

export function parseInviteMessage(content) {
  if (typeof content !== "string" || !content.includes(INVITE_FENCE))
    return null;
  const match = FENCE_RE.exec(content);
  if (!match) return null;
  let data;
  try {
    data = JSON.parse(match[1].trim());
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || data.v !== 1) return null;
  const url = normalizeWsUrl(data.url);
  if (!url) return null;
  const token = typeof data.token === "string" ? data.token.trim() : "";
  if (!TOKEN_RE.test(token)) return null;
  let ownerPubkey;
  if (
    data.ownerPubkey !== undefined &&
    data.ownerPubkey !== null &&
    data.ownerPubkey !== ""
  ) {
    if (
      typeof data.ownerPubkey !== "string" ||
      !HEX64.test(data.ownerPubkey.trim())
    )
      return null;
    ownerPubkey = data.ownerPubkey.trim().toLowerCase();
  }
  const label =
    typeof data.label === "string" ? data.label.trim().slice(0, 80) : "";
  const host = extractHost(url);
  const routes = parseInviteRoutes(data.routes, url);
  return {
    v: 1,
    url,
    token,
    host,
    ...(label ? { label } : {}),
    ...(ownerPubkey ? { ownerPubkey } : {}),
    ...(routes.length ? { routes } : {}),
  };
}

/** `routes` with the invite's iroh route first, replacing a saved route to the
 * same node (the invite's address is the fresh one). */
function withInviteRoutes(routes, invite) {
  const iroh = invite.routes?.find((route) => route.type === "iroh");
  if (!iroh) return routes;
  return [
    iroh,
    ...routes.filter(
      (route) => !(route.type === "iroh" && route.nodeId === iroh.nodeId),
    ),
  ];
}

export function isOneToOneDm(channel) {
  return Boolean(
    channel &&
      channel.channelType === "dm" &&
      !channel.archived &&
      Array.isArray(channel.participants) &&
      channel.participants.length === 1,
  );
}

export function isInviteForViewer(invite, viewer, authorId) {
  if (!invite || typeof viewer !== "string" || !viewer) return false;
  const me = viewer.toLowerCase();
  if (typeof authorId === "string" && authorId.toLowerCase() === me)
    return false;
  if (invite.ownerPubkey && invite.ownerPubkey.toLowerCase() !== me)
    return false;
  return true;
}

const machineHasUrl = (machine, url) =>
  [
    machine.url,
    ...machine.routes.filter((r) => r?.type === "wss").map((r) => r.url),
  ].some((u) => normalizeWsUrl(u) === url);

/** The saved machine this invite already connects to, or undefined. */
export function configuredMachine(invite, machines = remoteMachinesSnapshot()) {
  if (!invite) return undefined;
  const url = normalizeWsUrl(invite.url);
  return machines.find(
    (m) => m.token === invite.token && machineHasUrl(m, url),
  );
}

export const isAlreadyConfigured = (invite, machines) =>
  Boolean(configuredMachine(invite, machines));

const irohNodes = (routes) =>
  (routes ?? []).filter((r) => r?.type === "iroh").map((r) => r.nodeId);

/**
 * What to call a machine just connected: its address when that name was
 * checked, else (an iroh route answers for any name the invite claims) its
 * own name and node id, "via private link".
 */
export function connectedMachineName(invite, hello, iroh) {
  if (!iroh) return invite.host;
  const name = hello?.host || invite.label || "a machine";
  return `${name} (node ${iroh.nodeId.slice(0, 8)}…, via private link)`;
}

/**
 * Connect to the invited machine and, once it answers, add it to the saved
 * machines as a guest. A machine already saved as a guest at the same address
 * gets the new invite's access; every other machine, and the one in use, stays
 * as it is. A failure saves nothing.
 *
 * An invite's iroh route has no TLS name check: whoever holds that node
 * answers. So a machine already saved takes it only for its saved node (a
 * fresh address), or once the machine at the invite's TLS-checked wss URL
 * accepted the invite's token; otherwise the route is ignored and the invite
 * renews over wss as before. `name` is what to call the machine.
 */
export async function acceptInvite(client, invite, messageId) {
  if (!invite) throw new Error("Invalid invite.");
  const url = normalizeWsUrl(invite.url);
  const wss = [{ type: "wss", url }];
  const machines = remoteMachinesSnapshot();
  const current = configuredMachine(invite, machines);
  const renewed = current
    ? undefined
    : machines.find((m) => TOKEN_RE.test(m.token) && machineHasUrl(m, url));
  const saved = current ?? renewed;
  const offered = invite.routes?.find((route) => route.type === "iroh");
  let iroh =
    offered && (!saved || irohNodes(saved.routes).includes(offered.nodeId))
      ? offered
      : undefined;
  let hello;
  if (offered && !iroh) {
    // Another node for a saved machine: only if the real machine, over its
    // checked name, accepts this token. If it can't be reached, ignore it.
    try {
      hello = await client.tryMachine({
        id: "invite",
        url,
        token: invite.token,
        routes: wss,
      });
      iroh = offered;
    } catch {
      iroh = undefined;
    }
  }
  const routed = (routes) =>
    iroh ? withInviteRoutes(routes, { routes: [iroh] }) : routes;
  // An iroh route goes first, so the machine is tried (and kept) over iroh.
  hello ??= await client.tryMachine(
    current
      ? { ...current, routes: routed(current.routes) }
      : { id: "invite", url, token: invite.token, routes: routed(wss) },
  );
  if (current) {
    if (iroh)
      updateRemoteMachine(current.id, { routes: routed(current.routes) });
    await client.reconnect(current.id);
  } else if (renewed)
    updateRemoteMachine(renewed.id, {
      token: invite.token,
      ...(iroh ? { routes: routed(renewed.routes) } : {}),
    });
  else
    addRemoteMachine({
      url,
      ...(iroh ? { routes: routed(wss) } : {}),
      token: invite.token,
      role: hello?.role === "admin" ? "admin" : "guest",
      machineId: hello?.machineId,
      host: hello?.host,
      platform: hello?.platform,
      capabilities: hello?.capabilities,
    });
  if (messageId) setInviteDecision(messageId, "accepted");
  // A new machine reached over the invite's own node: its name is unchecked.
  return {
    hello,
    name: connectedMachineName(invite, hello, saved ? undefined : iroh),
  };
}

function findChannel(session, channelId) {
  if (!session?.channels || !channelId) return undefined;
  const listed = session.channels.list?.()?.channels;
  if (Array.isArray(listed)) {
    const found = listed.find((c) => c.id === channelId);
    if (found) return found;
  }
  return session.channels.get?.(channelId);
}

function senderDisplayName(session, pubkey) {
  if (!pubkey) return "A community member";
  const profile = session?.profiles?.snapshot?.()?.get(pubkey);
  if (profile?.name) return profile.name;
  if (profile?.username) return profile.username;
  return `${pubkey.slice(0, 8)}…`;
}

export function createInviteFeature({ React, client, relay, uiKit, Btn }) {
  const { h, Note } = uiKit;

  function useRelaySnapshot() {
    return React.useSyncExternalStore(
      (onStoreChange) =>
        relay?.subscribe ? relay.subscribe(onStoreChange) : () => {},
      () => relay?.snapshot?.() ?? { status: "disconnected" },
    );
  }

  function useDecision(messageId) {
    return React.useSyncExternalStore(subscribeInviteDecisions, () =>
      getInviteDecision(messageId),
    );
  }

  function useProfileName(session, pubkey) {
    const [, setTick] = React.useState(0);
    React.useEffect(() => {
      if (!session?.profiles || !pubkey) return undefined;
      void session.profiles.ensure?.([pubkey], "background")?.catch?.(() => {});
      return session.profiles.subscribe?.(() => setTick((t) => t + 1));
    }, [session, pubkey]);
    return senderDisplayName(session, pubkey);
  }

  function InviteOverlay() {
    const relaySnap = useRelaySnapshot();
    const session =
      relaySnap?.status === "ready" ? relaySnap.session : undefined;
    const viewer = relaySnap?.status === "ready" ? relaySnap.viewer : undefined;
    const [queue, setQueue] = React.useState([]);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [connected, setConnected] = React.useState(null);
    const dismissedThisRunRef = React.useRef(new Set());

    const enqueue = React.useCallback((entry) => {
      if (!entry?.messageId || dismissedThisRunRef.current.has(entry.messageId))
        return;
      if (getInviteDecision(entry.messageId)) return;
      if (isAlreadyConfigured(entry.invite)) return;
      setQueue((prev) => {
        if (prev.some((item) => item.messageId === entry.messageId))
          return prev;
        return [entry, ...prev].sort(
          (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
        );
      });
    }, []);

    // Drop queued entries if accepted/declined elsewhere (e.g. via the inline DM card).
    React.useEffect(
      () =>
        subscribeInviteDecisions(() => {
          setQueue((prev) =>
            prev.filter((item) => !getInviteDecision(item.messageId)),
          );
        }),
      [],
    );

    // Live incoming 1:1 DM listener + startup scan of recent/unread 1:1 DMs.
    React.useEffect(() => {
      if (!session || !viewer) return undefined;
      let disposed = false;
      const awaitingChannel = new Map();
      const windowStops = new Set();

      const tryAdmit = (channelId, messageId, authorId, content, createdAt) => {
        const invite = parseInviteMessage(content);
        if (!invite || !isInviteForViewer(invite, viewer, authorId)) return;
        if (getInviteDecision(messageId) || isAlreadyConfigured(invite)) return;
        const ch = findChannel(session, channelId);
        if (ch) {
          if (isOneToOneDm(ch)) {
            enqueue({
              channelId,
              messageId,
              authorId,
              invite,
              createdAt: createdAt || 0,
            });
          }
          return;
        }
        // Brand-new DM: wait for the channel roster entry to land.
        awaitingChannel.set(messageId, {
          channelId,
          messageId,
          authorId,
          invite,
          createdAt: createdAt || 0,
        });
        session.channels?.ensureList?.();
      };

      const flushAwaiting = () => {
        if (disposed || awaitingChannel.size === 0) return;
        for (const [id, item] of [...awaitingChannel.entries()]) {
          const ch = findChannel(session, item.channelId);
          if (!ch) continue;
          awaitingChannel.delete(id);
          if (isOneToOneDm(ch)) enqueue(item);
        }
      };

      const stopIncoming = session.subscribeIncoming?.((messages) => {
        if (disposed || !Array.isArray(messages)) return;
        for (const msg of messages) {
          if (!msg?.channelId || !msg?.messageId) continue;
          tryAdmit(
            msg.channelId,
            msg.messageId,
            msg.authorId,
            msg.previewContent,
            msg.createdAt,
          );
        }
      });

      const scannedDms = new Set();
      const scanDmWindow = (channelId) => {
        if (disposed || scannedDms.has(channelId) || !session.channels?.window)
          return;
        scannedDms.add(channelId);
        const nowSecs = Math.floor(Date.now() / 1000);
        const inspect = () => {
          if (disposed) return true;
          const win = session.channels.window(channelId);
          if (!win || win.status === "idle" || win.status === "loading")
            return false;
          if (win.status === "ready" && Array.isArray(win.rows)) {
            const recentInvites = [];
            for (const row of win.rows) {
              if (!row?.id || !row?.content) continue;
              if (
                row.createdAt &&
                nowSecs - row.createdAt > INVITE_MAX_AGE_SECS
              )
                continue;
              const invite = parseInviteMessage(row.content);
              if (!invite || !isInviteForViewer(invite, viewer, row.authorId))
                continue;
              recentInvites.push({
                channelId,
                messageId: row.id,
                authorId: row.authorId,
                invite,
                createdAt: row.createdAt || 0,
              });
            }
            recentInvites.sort(
              (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
            );
            const newest = recentInvites[0];
            if (
              newest &&
              !getInviteDecision(newest.messageId) &&
              !isAlreadyConfigured(newest.invite)
            ) {
              enqueue(newest);
            }
          }
          return true;
        };
        session.channels.ensure?.(channelId);
        if (inspect()) return;
        let stopWin;
        const timer = setTimeout(() => {
          stopWin?.();
          windowStops.delete(cleanup);
        }, 10000);
        const cleanup = () => {
          clearTimeout(timer);
          stopWin?.();
          windowStops.delete(cleanup);
        };
        stopWin = session.channels.subscribeWindow?.(channelId, () => {
          if (inspect()) cleanup();
        });
        windowStops.add(cleanup);
      };

      const scanDms = () => {
        if (disposed || !session.channels?.list) return;
        flushAwaiting();
        const list = session.channels.list();
        if (list?.status !== "ready" || !Array.isArray(list.channels)) return;
        const nowSecs = Math.floor(Date.now() / 1000);
        const hasConfiguredServer = remoteMachinesSnapshot().length > 0;
        const dms = list.channels
          .filter((ch) => isOneToOneDm(ch))
          .filter((ch) => {
            const unreadCount =
              session.unread?.snapshot?.({ kind: "channel", channelId: ch.id })
                ?.observedCount ?? 0;
            if (unreadCount > 0) return true;
            if (hasConfiguredServer) return false;
            return (
              !ch.lastActivityAt ||
              nowSecs - ch.lastActivityAt <= INVITE_MAX_AGE_SECS
            );
          })
          .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
          .slice(0, 5);
        for (const dm of dms) scanDmWindow(dm.id);
      };

      const stopList = session.channels?.subscribeList?.(scanDms);
      session.channels?.ensureList?.();
      scanDms();

      return () => {
        disposed = true;
        stopIncoming?.();
        stopList?.();
        for (const cleanup of [...windowStops]) cleanup();
        windowStops.clear();
      };
    }, [session, viewer, enqueue]);

    const active = queue[0];
    const senderName = useProfileName(session, active?.authorId);

    const dismissForNow = React.useCallback(() => {
      if (busy) return;
      if (connected) {
        setConnected(null);
        setError("");
        return;
      }
      if (!active) return;
      dismissedThisRunRef.current.add(active.messageId);
      setError("");
      setQueue((prev) =>
        prev.filter((item) => item.messageId !== active.messageId),
      );
    }, [active, busy, connected]);

    React.useEffect(() => {
      if (!active && !connected) return undefined;
      const onKey = (e) => {
        if (e.key === "Escape") dismissForNow();
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [active, connected, dismissForNow]);

    if (!active && !connected) return null;

    const handleAccept = async () => {
      if (!active || busy) return;
      setBusy(true);
      setError("");
      try {
        const { hello, name } = await acceptInvite(
          client,
          active.invite,
          active.messageId,
        );
        setQueue((prev) =>
          prev.filter((item) => item.messageId !== active.messageId),
        );
        setConnected({
          host: name,
          label: hello?.label || active.invite.label || "",
        });
      } catch (e) {
        setError(String(e?.message ?? e));
      } finally {
        setBusy(false);
      }
    };

    const handleDecline = () => {
      if (!active || busy) return;
      setInviteDecision(active.messageId, "declined");
      setError("");
      setQueue((prev) =>
        prev.filter((item) => item.messageId !== active.messageId),
      );
    };

    return h(
      "div",
      {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "Self-hosted Agents invite",
        style: {
          position: "fixed",
          inset: 0,
          zIndex: 9999,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "var(--space-4, 16px)",
          background: "rgba(0, 0, 0, 0.52)",
          backdropFilter: "blur(2px)",
        },
        onClick: (e) => {
          if (e.target === e.currentTarget) dismissForNow();
        },
      },
      h(
        "div",
        {
          style: {
            width: "min(440px, 100%)",
            display: "grid",
            gap: "var(--space-3, 12px)",
            padding: "var(--space-5, 20px)",
            borderRadius: "var(--radius-modal, 14px)",
            background:
              "var(--surface-elevated, var(--surface-panel, #1e1e22))",
            color: "var(--text-standard)",
            border: "1px solid var(--border-standard)",
            boxShadow: "0 18px 48px rgba(0, 0, 0, 0.35)",
          },
        },
        h(
          "div",
          {
            style: {
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "var(--space-2)",
            },
          },
          h(
            "strong",
            { style: { fontSize: "1.05rem" } },
            connected
              ? "Connected to Self-hosted Agents"
              : "Self-hosted Agents invite",
          ),
          h(
            "button",
            {
              type: "button",
              "aria-label": "Close",
              disabled: busy,
              onClick: dismissForNow,
              style: {
                background: "transparent",
                border: "none",
                color: "var(--text-secondary)",
                cursor: busy ? "default" : "pointer",
                fontSize: "1.1rem",
                lineHeight: 1,
                padding: "4px 6px",
              },
            },
            "×",
          ),
        ),
        connected
          ? h(
              React.Fragment,
              null,
              h(
                Note,
                null,
                `Connected to ${connected.host}${connected.label ? ` as ${connected.label}` : ""}. You can now create agents on this machine in Agents → New agent.`,
              ),
              h(
                "div",
                {
                  style: {
                    display: "flex",
                    justifyContent: "flex-end",
                    gap: "var(--space-2)",
                  },
                },
                h(Btn, { variant: "primary", onClick: dismissForNow }, "Done"),
              ),
            )
          : h(
              React.Fragment,
              null,
              h(
                "p",
                { style: { margin: 0, lineHeight: 1.5 } },
                h("strong", null, senderName),
                " invited you to run agents on the machine ",
                h("code", null, active.invite.host),
                ".",
              ),
              h(
                Note,
                null,
                "Accept & Connect adds it to your machines, so you can create agents on it in Agents → New agent.",
              ),
              error && h(Note, { tone: "error" }, error),
              h(
                "div",
                {
                  style: {
                    display: "flex",
                    justifyContent: "flex-end",
                    gap: "var(--space-2)",
                    marginTop: "var(--space-1)",
                  },
                },
                h(
                  Btn,
                  { variant: "subtle", disabled: busy, onClick: handleDecline },
                  "Decline",
                ),
                h(
                  Btn,
                  {
                    variant: "primary",
                    disabled: busy,
                    onClick: () => void handleAccept(),
                  },
                  busy ? "Connecting…" : "Accept & Connect",
                ),
              ),
            ),
      ),
    );
  }

  function InviteMessageCard({ message }) {
    const relaySnap = useRelaySnapshot();
    const session =
      relaySnap?.status === "ready" ? relaySnap.session : undefined;
    const viewer = relaySnap?.status === "ready" ? relaySnap.viewer : undefined;
    // Renders again when the saved machines change.
    React.useSyncExternalStore(client.subscribe, client.snapshot);
    const decision = useDecision(message?.id);
    const [, setListTick] = React.useState(0);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [okNote, setOkNote] = React.useState("");
    const senderName = useProfileName(session, message?.authorId);

    React.useEffect(() => {
      if (!session?.channels?.subscribeList) return undefined;
      return session.channels.subscribeList(() => setListTick((t) => t + 1));
    }, [session]);

    const invite = parseInviteMessage(message?.content);
    if (!invite) return null;

    const channel = findChannel(session, message?.channelId);
    const channelKnown = Boolean(channel);
    const isDm = isOneToOneDm(channel);
    const isOwn = Boolean(
      viewer &&
        message?.authorId &&
        message.authorId.toLowerCase() === viewer.toLowerCase(),
    );
    const wrongRecipient = Boolean(
      !isOwn &&
        invite.ownerPubkey &&
        viewer &&
        invite.ownerPubkey.toLowerCase() !== viewer.toLowerCase(),
    );
    const configuredNow = isAlreadyConfigured(invite);

    const handleAccept = async () => {
      if (busy) return;
      setBusy(true);
      setError("");
      setOkNote("");
      try {
        const { hello, name } = await acceptInvite(client, invite, message.id);
        setOkNote(
          `Connected to ${name}${hello?.label ? ` as ${hello.label}` : ""}. Create agents in Agents → New agent.`,
        );
      } catch (e) {
        setError(String(e?.message ?? e));
      } finally {
        setBusy(false);
      }
    };

    const handleDecline = () => {
      if (busy) return;
      setInviteDecision(message.id, "declined");
      setError("");
      setOkNote("");
    };

    const statusBadge = isOwn
      ? "Sent"
      : configuredNow
        ? "Connected ✓"
        : decision === "accepted"
          ? "Accepted"
          : decision === "declined"
            ? "Declined"
            : "";

    return h(
      "div",
      {
        style: {
          maxWidth: "420px",
          display: "grid",
          gap: "var(--space-2, 8px)",
          padding: "var(--space-3, 12px)",
          borderRadius: "var(--radius-control, 10px)",
          background: "var(--surface-inset)",
          border: "1px solid var(--border-standard)",
        },
      },
      h(
        "div",
        {
          style: {
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--space-2)",
          },
        },
        h(
          "strong",
          null,
          isOwn
            ? "Self-hosted Agents invite sent"
            : "Self-hosted Agents invite",
        ),
        statusBadge &&
          h(
            "span",
            {
              className: "text-body-sm text-secondary",
              style: { fontWeight: 600 },
            },
            statusBadge,
          ),
      ),
      isOwn
        ? h(
            Note,
            null,
            `Machine: ${invite.host}${invite.label ? ` · For ${invite.label}` : ""}. Their Buzz app will prompt them to accept & connect.`,
          )
        : !channelKnown
          ? h(Note, null, `Machine: ${invite.host} — loading conversation…`)
          : !isDm
            ? h(
                Note,
                { tone: "error" },
                "For safety, Self-hosted Agents invites can only be accepted in a 1:1 direct message.",
              )
            : wrongRecipient
              ? h(
                  Note,
                  null,
                  "This invite is bound to a different Buzz account.",
                )
              : h(
                  React.Fragment,
                  null,
                  h(
                    Note,
                    null,
                    configuredNow
                      ? `Connected to ${invite.host}.`
                      : `${senderName} invited you to run agents on the machine ${invite.host}.`,
                  ),
                  okNote && h(Note, null, okNote),
                  error && h(Note, { tone: "error" }, error),
                  h(
                    "div",
                    {
                      style: {
                        display: "flex",
                        gap: "var(--space-2)",
                        flexWrap: "wrap",
                      },
                    },
                    configuredNow
                      ? h(
                          Btn,
                          {
                            variant: "subtle",
                            size: "sm",
                            disabled: busy,
                            onClick: () => void handleAccept(),
                          },
                          busy ? "Reconnecting…" : "Reconnect",
                        )
                      : h(
                          React.Fragment,
                          null,
                          h(
                            Btn,
                            {
                              variant: "primary",
                              size: "sm",
                              disabled: busy,
                              onClick: () => void handleAccept(),
                            },
                            busy ? "Connecting…" : "Accept & Connect",
                          ),
                          decision !== "declined" &&
                            h(
                              Btn,
                              {
                                variant: "subtle",
                                size: "sm",
                                disabled: busy,
                                onClick: handleDecline,
                              },
                              "Decline",
                            ),
                        ),
                  ),
                ),
    );
  }

  return {
    InviteOverlay,
    InviteMessageCard,
    matchesInviteMessage: (message) =>
      Boolean(parseInviteMessage(message?.content)),
  };
}
