// Passive 1:1 DM guest invites (recipient side): invite parsing/validation,
// saved accept/decline decisions, the automatic Accept & Connect overlay and
// the inline DM card. Sending them is invite-send.js's.

import { Badge } from "../../shared/design-system/ui/Badge";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { MachineRpcError } from "../../features/agents/machine-connection";
import {
  addRemoteMachine,
  remoteMachinesSnapshot,
  updateRemoteMachine,
} from "../../features/agents/remote-machines";
import { irohEndpointNodeId } from "../../features/communities/invite-iroh-route";
import { openQuestion } from "../../features/communities/open-question";
import { quotableName } from "../../features/communities/quotable-name";

export const INVITE_FENCE = "buzz-host-invite";
export const INVITE_STATE_KEY = "local.buzz-host.invite-state.v1";
export const INVITE_MAX_AGE_SECS = 7 * 24 * 60 * 60;
/** Ordinary messages within this time share one look for a missed invite. */
export const TRAFFIC_SCAN_MS = 15_000;

export const HEX64 = /^[0-9a-f]{64}$/i;
export const TOKEN_RE = /^bhg_[0-9a-fA-F]{16,}$/;
const FENCE_RE = /```buzz-host-invite[ \t]*\r?\n([\s\S]*?)\r?\n```/;
const MAX_STORED_DECISIONS = 100;
/** A click this soon after an answer is still aimed at the answered popup. */
const ANSWER_SETTLE_MS = 600;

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

const irohNodes = (routes) =>
  (routes ?? []).filter((r) => r?.type === "iroh").map((r) => r.nodeId);

const offeredIroh = (invite) =>
  invite?.routes?.find((route) => route.type === "iroh");

/**
 * The iroh node a saved machine trusts: the one a TLS-checked hello pinned,
 * else (no pin) the one node its iroh routes name. Invites always pin the node
 * they keep, so an unpinned route came from a trusted source (the pairing
 * link, the local buzz-host, the Machines page). An unverified machine trusts
 * none.
 */
export function trustedIrohNode(machine) {
  if (!machine || machine.unverified) return undefined;
  if (machine.pinnedIrohNodeId) return machine.pinnedIrohNodeId;
  const nodes = [...new Set(irohNodes(machine.routes))];
  return nodes.length === 1 ? nodes[0] : undefined;
}

/** An error buzz-host itself answered with (a refused token, say): the
 * machine is up at its checked address, so nothing else is tried. */
const answeredError = (error) =>
  error instanceof MachineRpcError || error?.name === "MachineRpcError";

/** The saved machine added over this node's iroh route alone (unverified), if any. */
const unverifiedForNode = (machines, nodeId) =>
  nodeId
    ? machines.find((m) => m.unverified && irohNodes(m.routes).includes(nodeId))
    : undefined;

/**
 * The saved machine this invite already connects to, or undefined. A machine
 * added over an unchecked iroh route has no address of its own: it matches
 * only an invite with its token and node, never by the URL it claimed.
 */
export function configuredMachine(invite, machines = remoteMachinesSnapshot()) {
  if (!invite) return undefined;
  const url = normalizeWsUrl(invite.url);
  const node = offeredIroh(invite)?.nodeId;
  return machines.find(
    (m) =>
      m.token === invite.token &&
      (m.unverified
        ? Boolean(node) && irohNodes(m.routes).includes(node)
        : machineHasUrl(m, url)),
  );
}

export const isAlreadyConfigured = (invite, machines) =>
  Boolean(configuredMachine(invite, machines));

/** The iroh node id a machine's `hello` names (newer buzz-host), or undefined. */
export function helloIrohNodeId(hello) {
  const id = typeof hello?.irohNodeId === "string" ? hello.irohNodeId : "";
  return HEX64.test(id) ? id.toLowerCase() : undefined;
}

const nodeLabel = (iroh) => `node ${iroh.nodeId.slice(0, 8)}…`;

/** The saved name of a machine only an unchecked iroh route vouches for. */
export const unverifiedMachineName = (iroh) =>
  `Unverified machine (${nodeLabel(iroh)})`;

/**
 * What to call a machine just connected: its address when that name was
 * checked, else (an iroh route answers for any name the invite claims) an
 * unverified machine by node id, "via private link", with the name it gives
 * itself only as its claim.
 */
export function connectedMachineName(invite, hello, iroh) {
  if (!iroh) return invite.host;
  const host = quotableName(String(hello?.host ?? ""));
  const says = host ? ` — says it is “${host}”` : "";
  return `Unverified machine (${nodeLabel(iroh)}, via private link)${says}`;
}

/** The DM card's line for an invite whose machine is saved here. */
export function configuredInviteNote(invite, machine) {
  const node = machine?.unverified ? irohNodes(machine.routes)[0] : undefined;
  return node
    ? `Connected to an unverified machine (${nodeLabel({ nodeId: node })}, via private link).`
    : `Connected to ${invite.host}.`;
}

/** `routes` without iroh routes to nodes other than `pin`, with `fresh` (an
 * address for `pin`) first. */
function pinnedRoutes(routes, pin, fresh) {
  const kept = routes.filter((r) => r.type !== "iroh" || r.nodeId === pin);
  return fresh ? withInviteRoutes(kept, { routes: [fresh] }) : kept;
}

/**
 * Connect to the invited machine and, once it answers, add it to the saved
 * machines as a guest. A machine already saved as a guest at the same address
 * gets the new invite's access; every other machine, and the one in use, stays
 * as it is. A failure saves nothing.
 *
 * An invite's iroh route has no TLS name check: whoever holds that node
 * answers. So the invite is checked over its TLS-checked wss URL first, and
 * an iroh route is kept only for the node that `hello` names (`irohNodeId`),
 * and only once it was dialled; that node is pinned on the machine, and every
 * saved route to another node is dropped. When the wss URL can't be reached:
 * a saved machine uses only its trusted node (`trustedIrohNode`), and a new
 * machine is saved as its own unverified entry, keyed by node id, never by the
 * URL it claims. When the machine answers there and refuses the invite (its
 * token, say), that is the answer: nothing is saved and no iroh route is tried.
 * `name` is what to call the machine.
 */
export async function acceptInvite(client, invite, messageId) {
  if (!invite) throw new Error("Invalid invite.");
  const url = normalizeWsUrl(invite.url);
  const wss = [{ type: "wss", url }];
  const machines = remoteMachinesSnapshot();
  const current = configuredMachine(invite, machines);
  const offered = offeredIroh(invite);
  // A saved machine at this address whose guest access the invite renews.
  const renewed = current
    ? undefined
    : machines.find(
        (m) => !m.unverified && TOKEN_RE.test(m.token) && machineHasUrl(m, url),
      );
  const saved = current?.unverified ? undefined : (current ?? renewed);
  const done = (hello, name) => {
    if (messageId) setInviteDecision(messageId, "accepted");
    return { hello, name };
  };

  let hello;
  let wssError;
  try {
    hello = await client.tryMachine({
      id: "invite",
      url,
      token: invite.token,
      routes: wss,
    });
  } catch (error) {
    if (answeredError(error)) throw error;
    wssError = error;
  }

  if (hello) {
    // Checked: the real machine named its own node (or none, on older hosts,
    // or while its tunnel restarts: a saved machine then keeps the node it
    // trusts, and only routes to other nodes go).
    const named = helloIrohNodeId(hello);
    const pin = named ?? trustedIrohNode(saved);
    let fresh;
    if (named && offered?.nodeId === named) {
      try {
        await client.tryMachine({
          id: "invite",
          url: "",
          token: invite.token,
          routes: [offered],
        });
        fresh = offered;
      } catch {
        // Not reachable now: keep the machine on wss rather than save a dead route.
      }
    }
    const pinned = { pinnedIrohNodeId: pin };
    // A machine first added over that same node, unverified, is this one.
    const upgrade = saved ? undefined : unverifiedForNode(machines, named);
    if (saved) {
      updateRemoteMachine(saved.id, {
        ...(saved === renewed ? { token: invite.token } : {}),
        routes: pinnedRoutes(saved.routes, pin, fresh),
        ...pinned,
      });
      if (saved === current) await client.reconnect(current.id);
    } else if (upgrade) {
      updateRemoteMachine(upgrade.id, {
        name: invite.host,
        url,
        token: invite.token,
        routes: pinnedRoutes([...upgrade.routes, ...wss], pin, fresh),
        unverified: undefined,
        role: hello?.role === "admin" ? "admin" : "guest",
        machineId: hello?.machineId,
        host: hello?.host,
        ...pinned,
      });
    } else
      addRemoteMachine({
        url,
        routes: pinnedRoutes(wss, pin, fresh),
        token: invite.token,
        role: hello?.role === "admin" ? "admin" : "guest",
        machineId: hello?.machineId,
        host: hello?.host,
        platform: hello?.platform,
        capabilities: hello?.capabilities,
        ...pinned,
      });
    return done(hello, invite.host);
  }

  if (saved) {
    // Fail closed: only the node the machine trusts.
    const pin = trustedIrohNode(saved);
    const trusted = pin ? irohNodes(saved.routes).includes(pin) : false;
    if (!trusted) {
      if (!offered && !irohNodes(saved.routes).length) throw wssError;
      const why = String(wssError?.message ?? wssError);
      throw new Error(
        `Couldn't check this invite with ${invite.host} at its public address (${why}). ` +
          "Buzz uses a machine's private link only after checking it over the public address. " +
          "Ask the machine's owner for a fresh invite while its public route is on, or remove this machine and add it again.",
      );
    }
    const fresh = offered?.nodeId === pin ? offered : undefined;
    const routes = pinnedRoutes(
      saved.routes.filter((r) => r.type === "iroh"),
      pin,
      fresh,
    );
    hello = await client.tryMachine(
      saved === current
        ? { ...current, routes }
        : { id: "invite", url, token: invite.token, routes },
    );
    updateRemoteMachine(saved.id, {
      ...(saved === renewed ? { token: invite.token } : {}),
      routes: pinnedRoutes(saved.routes, pin, fresh),
    });
    if (saved === current) await client.reconnect(current.id);
    return done(hello, invite.host);
  }

  // Not saved, and the public address didn't answer: only the invite's own
  // node, as an unverified machine of its own.
  if (!offered) throw wssError;
  const same = current ?? unverifiedForNode(machines, offered.nodeId);
  hello = await client.tryMachine(
    same?.token === invite.token
      ? { ...same, routes: [offered] }
      : { id: "invite", url: "", token: invite.token, routes: [offered] },
  );
  if (same) {
    updateRemoteMachine(same.id, {
      token: invite.token,
      routes: withInviteRoutes(same.routes, { routes: [offered] }),
    });
    if (same === current) await client.reconnect(same.id);
  } else
    addRemoteMachine({
      name: unverifiedMachineName(offered),
      url: "",
      routes: [offered],
      token: invite.token,
      role: "guest",
      platform: hello?.platform,
      capabilities: hello?.capabilities,
      unverified: true,
    });
  return done(hello, connectedMachineName(invite, hello, offered));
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

/** ` as "LABEL"`: the label is the sender's or the machine's word, so it is
 * cleaned and in quotes. */
function asLabel(label) {
  const name = quotableName(String(label ?? ""));
  return name ? ` as "${name}"` : "";
}

/** Room for a machine to say what went wrong and what to do about it. */
const MAX_ANSWER = 160;

/** Why an invite failed. What the machine itself answered is quoted and cut
 * short: it can't pass for Buzz's own words. */
export function inviteFailure(error) {
  const text = String(error?.message ?? error);
  if (!answeredError(error)) return text;
  const answer = quotableName(text, MAX_ANSWER, "…");
  return answer
    ? `The machine didn't accept this invite. It says: "${answer}"`
    : "The machine didn't accept this invite.";
}

/** Whether a waiting invite is no longer worth asking about. */
const outdated = ({ invite, createdAt }) =>
  isAlreadyConfigured(invite) ||
  (createdAt > 0 && Date.now() / 1000 - createdAt > INVITE_MAX_AGE_SECS);

/** `queue` without the entries `gone`. When that brings up another invite, it
 * is one still worth asking about. */
function advance(queue, gone) {
  const left = queue.filter((item) => !gone(item));
  return left[0] === queue[0] ? left : left.filter((item) => !outdated(item));
}

/** Who sent an invite. A profile name is self-chosen, so it is cleaned and in
 * quotes: it can't pass for Buzz's own words. */
function senderDisplayName(session, pubkey) {
  if (!pubkey) return "A community member";
  const profile = session?.profiles?.snapshot?.()?.get(pubkey);
  const name =
    quotableName(profile?.name || "") || quotableName(profile?.username || "");
  return name ? `"${name}"` : `${pubkey.slice(0, 8)}…`;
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

  /** Who invites, then the checked address on a line of its own. */
  const invitation = (senderName, host) =>
    h(
      React.Fragment,
      null,
      `${senderName} invited you to run agents on this machine: `,
      h(
        "span",
        { className: "mt-1 block text-mono-sm break-all text-primary" },
        host,
      ),
    );

  function InviteOverlay() {
    const relaySnap = useRelaySnapshot();
    const session =
      relaySnap?.status === "ready" ? relaySnap.session : undefined;
    const viewer = relaySnap?.status === "ready" ? relaySnap.viewer : undefined;
    const [queue, setQueue] = React.useState([]);
    const [busy, setBusy] = React.useState(false);
    // The invite it is about, so it never shows under another one.
    const [failure, setFailure] = React.useState(null);
    const [connected, setConnected] = React.useState(null);
    const dismissedThisRunRef = React.useRef(new Set());
    const answeredAtRef = React.useRef(Number.NEGATIVE_INFINITY);

    const enqueue = React.useCallback((entry) => {
      if (!entry?.messageId || dismissedThisRunRef.current.has(entry.messageId))
        return;
      if (getInviteDecision(entry.messageId)) return;
      if (isAlreadyConfigured(entry.invite)) return;
      setQueue((prev) => {
        if (prev.some((item) => item.messageId === entry.messageId))
          return prev;
        // The open invite stays until it is answered; the rest wait, newest first.
        const [open, ...waiting] = prev;
        if (!open) return [entry];
        return [
          open,
          ...[entry, ...waiting].sort(
            (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
          ),
        ];
      });
    }, []);

    // Drop queued entries if accepted/declined elsewhere (e.g. via the inline DM card).
    React.useEffect(
      () =>
        subscribeInviteDecisions(() => {
          setQueue((prev) =>
            advance(prev, (item) => getInviteDecision(item.messageId)),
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
        if (disposed || !session.channels?.window) return;
        const scanned = scannedDms.has(channelId);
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
        // Looked through before: only look at what Buzz holds. It brings the
        // chats it holds up to date after a reconnect, so this asks nothing.
        // It holds the last three chats used and those on screen, so an invite
        // missed in any other chat only shows its popup once that is opened.
        if (scanned) {
          inspect();
          return;
        }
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

      // A live invite arrives above, at once. Ordinary messages change the list
      // too, so they share one later scan: it finds an invite that came in
      // while this computer was offline, which is never announced as live.
      let trafficScan;
      const stopList = session.channels?.subscribeList?.(scanDms, {
        traffic: false,
      });
      const stopTraffic = session.channels?.subscribeList?.(() => {
        trafficScan ??= setTimeout(() => {
          trafficScan = undefined;
          scanDms();
        }, TRAFFIC_SCAN_MS);
      });
      session.channels?.ensureList?.();
      scanDms();

      return () => {
        disposed = true;
        stopIncoming?.();
        stopList?.();
        stopTraffic?.();
        clearTimeout(trafficScan);
        for (const cleanup of [...windowStops]) cleanup();
        windowStops.clear();
      };
    }, [session, viewer, enqueue]);

    const active = queue[0];
    // It waits while a private link offer's popup is open.
    const asks = Boolean(active || connected);
    const [asker] = React.useState(() => ({ asks: "machine-invite" }));
    const holder = React.useSyncExternalStore(
      openQuestion.subscribe,
      openQuestion.holder,
    );
    React.useLayoutEffect(() => {
      if (!asks) return undefined;
      openQuestion.claim(asker);
      const stop = openQuestion.subscribe(() => {
        if (openQuestion.holder() || !openQuestion.claim(asker)) return;
        // The other popup just closed: a click right after was meant for it.
        answeredAtRef.current = performance.now();
        // The machine may be connected, or the invite too old, by now.
        setQueue((prev) => prev.filter((item) => !outdated(item)));
      });
      return () => {
        stop();
        openQuestion.release(asker);
      };
    }, [asks, asker]);
    const senderName = useProfileName(session, active?.authorId);

    /** Whether an answer counts: not when it follows the last one so closely
     * that it was meant for the popup this one replaced. */
    const answers = (at) => {
      const since = at - answeredAtRef.current;
      if (busy || (since >= 0 && since <= ANSWER_SETTLE_MS)) return false;
      answeredAtRef.current = at;
      return true;
    };

    const dismissForNow = (at = performance.now()) => {
      if (!answers(at)) return;
      setFailure(null);
      if (connected) {
        setConnected(null);
        return;
      }
      if (!active) return;
      dismissedThisRunRef.current.add(active.messageId);
      setQueue((prev) =>
        advance(prev, (item) => item.messageId === active.messageId),
      );
    };

    if (!asks || holder !== asker) return null;
    const error =
      failure && failure.messageId === active?.messageId ? failure.text : "";

    const handleAccept = async (at) => {
      if (!active || !answers(at)) return;
      setBusy(true);
      setFailure(null);
      try {
        const { hello, name } = await acceptInvite(
          client,
          active.invite,
          active.messageId,
        );
        setQueue((prev) =>
          advance(prev, (item) => item.messageId === active.messageId),
        );
        setConnected({
          messageId: active.messageId,
          host: name,
          label: hello?.label || active.invite.label || "",
        });
      } catch (e) {
        setFailure({
          messageId: active.messageId,
          text: inviteFailure(e),
        });
      } finally {
        setBusy(false);
      }
    };

    const handleDecline = (at) => {
      if (!active || !answers(at)) return;
      setInviteDecision(active.messageId, "declined");
      setFailure(null);
      setQueue((prev) =>
        advance(prev, (item) => item.messageId === active.messageId),
      );
    };

    return h(
      Dialog,
      {
        // A popup of its own per invite, so a focused button is never reused
        // for another one.
        key: connected ? `connected:${connected.messageId}` : active.messageId,
        open: true,
        onOpenChange: (open) => !open && dismissForNow(),
        preventClose: busy,
        size: "compact",
        title: connected
          ? "Connected to Self-hosted Agents"
          : "Self-hosted Agents invite",
        description: connected
          ? `Connected to ${connected.host}${asLabel(connected.label)}. You can now create agents on this machine in Agents → New agent.`
          : invitation(senderName, active.invite.host),
        actions: connected
          ? h(
              Btn,
              {
                variant: "prominent",
                onClick: (event) => dismissForNow(event.timeStamp),
              },
              "Done",
            )
          : h(
              React.Fragment,
              null,
              h(
                Btn,
                {
                  disabled: busy,
                  onClick: (event) => handleDecline(event.timeStamp),
                },
                "Decline",
              ),
              h(
                Btn,
                {
                  variant: "prominent",
                  loading: busy,
                  onClick: (event) => void handleAccept(event.timeStamp),
                },
                "Accept & Connect",
              ),
            ),
      },
      !connected &&
        h(
          "div",
          { className: "grid gap-2" },
          h(
            Note,
            null,
            "Accept & Connect adds it to your machines, so you can create agents on it in Agents → New agent.",
          ),
          error && h(Note, { tone: "error" }, error),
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
    const configured = configuredMachine(invite);
    const configuredNow = Boolean(configured);

    const handleAccept = async () => {
      if (busy) return;
      setBusy(true);
      setError("");
      setOkNote("");
      try {
        const { hello, name } = await acceptInvite(client, invite, message.id);
        setOkNote(
          `Connected to ${name}${asLabel(hello?.label)}. Create agents in Agents → New agent.`,
        );
      } catch (e) {
        setError(inviteFailure(e));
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
        ? "Connected"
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
          gap: "var(--space-2)",
          padding: "var(--space-3)",
          borderRadius: "var(--radius-control)",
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
        h("span", { className: "text-label-sm" }, "Self-hosted Agents invite"),
        statusBadge &&
          h(
            Badge,
            { tone: configuredNow && !isOwn ? "success" : "neutral" },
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
                      ? configuredInviteNote(invite, configured)
                      : invitation(senderName, invite.host),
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
                              variant: "prominent",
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
