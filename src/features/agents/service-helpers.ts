// Module-level helpers of the agents service (service.ts).
import { sourceCompleted, sourceSignature } from "./attention";
import type { ConfigBase } from "./community-config";
import { headFields, type Saved } from "./config-writes";
import { createConfigChannels } from "./config-channels";
import type { TeamResult } from "./team-ops";
import type { RevertOutcome } from "./AgentConfigHistory";
import type { AgentRunners, Connection } from "./runner";
import { symbols } from "@deepseek-ai/cordis";
import { npubEncode } from "nostr-tools/nip19";
import { bytesToHex } from "nostr-tools/utils";
import {
  type AgentRecordBody,
  removeAgentFromChannels,
  archiveAgent,
  type OwnerConsent,
} from "./relay-removal";
import {
  communityDestination,
  RelayPolicyError,
  relayOrigin,
  resolveCommunity,
} from "../communities/destination";
import { avatarSource } from "../../shared/avatar-source";
import { newer, type EventData, type RelayEvent } from "../relay/events";
import { relayPartition } from "../relay/partition";
import type { RelayData } from "../relay/service";
import type { RelaySession } from "../relay/session";
import { parseSlug } from "./attention";
import type { AgentIdentity, OldTeam } from "./native";
import type { AgentKey } from "./membership";
import { setAttention, type AgentRecord, type Team } from "./store";
import {
  clearDeletedDefaultAgent,
  forgetDefaultAgent,
} from "../solo/default-agent";
import type {
  Agent,
  AgentChange,
  RegisteredAgentType,
  RetypePreview,
} from "./types";
import { freezeArray } from "../../shared/freeze-array.ts";

/** Most UTF-8 bytes one `AgentInstructions` text may have, after trimming.
 * It goes with every turn, so this matches a watch classifier's true/false
 * text, not the once-a-session blocks such as agent instructions. */
export const INSTRUCTIONS_TEXT_LIMIT = 4 * 1024;
/** Most UTF-8 bytes one conversation's instructions may have, after
 * trimming: room for a role's text, still small enough to send each turn. */
export const CONVERSATION_INSTRUCTIONS_LIMIT = 8 * 1024;
/** A hosted agent's instructions changed since the caller read them. */
export const HOSTED_INSTRUCTIONS_CHANGED =
  "Its instructions were changed elsewhere. Check the latest, then try again.";
/** Whether the binding's owner owns the agent, by the partition Yours uses. */
export function ownedBy(
  { owner }: Pick<AgentIdentity, "owner">,
  binding: Binding,
) {
  return binding.scope === relayPartition(binding.origin, owner);
}
/** Whether the agent is in Yours under the binding: its owner's, there. */
export function yours(identity: AgentIdentity, binding: Binding) {
  return (
    !identity.deleted &&
    originOf(identity.relay) === binding.origin &&
    ownedBy(identity, binding)
  );
}
/** The selected community is not the one a creation was prepared for. */
export class CommunityChanged extends Error {
  constructor() {
    super(
      "The community changed while saving. Save again to create the agent here.",
    );
    this.name = "CommunityChanged";
  }
}

/** Whether `value` can be sent as JSON, as every session's tool list is. */
export const serializable = (value: unknown) => {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
};
/** Bounds one cleanup attempt, whose relay steps otherwise wait on the outbox. */
export const CLEANUP_TIMEOUT_MS = 60_000;
/** How long this device's own relay attention writes show before a set
 * from the relay must show them. */
export const WRITTEN_MS = 60_000;
export const TIMER_TICK_MS = 5_000;
/** How often a failed connection to an unselected community is tried again. */
export const RETRY_MS = 30_000;
/** How long a tool call waits for a reloading community; past the 8-second
 * connection deadline, so a failed reload reports its own error. */
export const RELOAD_WAIT_MS = 10_000;
/** How often agents are said to be online; the relay keeps it 180 seconds. */
export const PRESENCE_MS = 60_000;
/** The most agents one presence event names. */
export const PRESENCE_BATCH = 256;
export const EMPTY = Object.freeze({});
export const blank = (key: AgentKey): AgentRecord => ({
  pubkey: key,
  attention: EMPTY,
  config: undefined,
});
/** What a membership other than the agent's home keeps of `record`: its
 * attention and timers. */
export const ownRecord = (
  key: AgentKey,
  { config: _, ...record }: AgentRecord,
): AgentRecord => ({ ...record, pubkey: key, config: undefined });
/** `record` with the owner's `change` to its settings; throws when the
 * change is not valid for it. */
export function changed(record: AgentRecord, change: AgentChange): AgentRecord {
  for (const [slug, expected] of Object.entries(
    change.attentionExpected ?? {},
  )) {
    if (JSON.stringify(record.attention[slug]) !== JSON.stringify(expected))
      throw new Error("Attention changed. Review it and try again.");
  }
  let next = record;
  if (change.config !== undefined) next = { ...next, config: change.config };
  if (change.attentionEnabled !== undefined) {
    const { attentionEnabled: _, ...rest } = next;
    next = change.attentionEnabled ? { ...rest, attentionEnabled: true } : rest;
  }
  for (const [slug, value] of Object.entries(change.attention ?? {}))
    next = setAttention(
      next,
      slug,
      value,
      undefined,
      change.restart?.includes(slug) ? "restart" : undefined,
    );
  for (const [slug, { enabled, expected }] of Object.entries(
    change.watchEnabled ?? {},
  )) {
    const current = next.attention[slug];
    if (!current || JSON.stringify(current) !== JSON.stringify(expected))
      throw new Error(
        "This watch changed. Review its current settings and try again.",
      );
    if (current.value.type === "interest") throw new Error("Choose a watch");
    if (enabled && current.value.type === "timer" && !current.value.enabled)
      throw new Error("Ask the agent to rearm this timer.");
    if (current.value.enabled !== enabled) {
      const history = next.attentionHistory;
      const completed = sourceCompleted(next.sourceRuns, current);
      next = setAttention(next, slug, { ...current.value, enabled });
      if (history) next = { ...next, attentionHistory: history };
      const updated = next.attention[slug];
      if (completed && updated)
        next = {
          ...next,
          sourceRuns: { ...next.sourceRuns, [slug]: sourceSignature(updated) },
        };
    }
  }
  // As the spec's writer: an Interest stays while anything still uses it,
  // a skipped watch too, which would otherwise run without it.
  const uses = [
    ...Object.values(next.attention),
    ...Object.values(next.skipped ?? {}),
  ].map(({ value }) => value as { type?: unknown; interest_id?: unknown });
  for (const [slug, value] of Object.entries(change.attention ?? {})) {
    const id = parseSlug(slug)?.id;
    if (value !== null || !slug.startsWith("interest/") || !id) continue;
    if (
      uses.some(
        (value) =>
          value && value.type !== "interest" && value.interest_id === id,
      )
    )
      throw new Error(
        "Remove or move the watches and timers that use this Interest first",
      );
  }
  return next;
}
/** A new agent's settings: its type's defaults. */
export function defaults(pubkey: string, type: RegisteredAgentType) {
  const { config, attention = {} } = type.defaults();
  let record: AgentRecord = { pubkey, attention: {}, config };
  for (const [slug, value] of Object.entries(attention))
    record = setAttention(record, slug, value);
  return record;
}
/** How long the classifier waits for a reply's parent before it goes on. */
export const PARENT_LOOKUP_MS = 5_000;
export const message = (error: unknown) =>
  String(error instanceof Error ? error.message : error);
/** The one of `items` whose id or exact name is `target`. */
export function pick<T>(
  items: readonly T[],
  target: string,
  keys: (item: T) => readonly [string, string],
  noun: "agent" | "team",
): T {
  const byId = items.find((item) => keys(item)[0] === target);
  if (byId) return byId;
  const named = items.filter((item) => keys(item)[1] === target);
  if (named.length > 1)
    throw new Error(
      `Several ${noun}s have that name; use its ${noun === "agent" ? "pubkey" : "id"}`,
    );
  const [found] = named;
  if (!found)
    throw new Error(`Your owner has no ${noun} here by that name or id`);
  return found;
}
/** The team sections for agent `self`: each team it is on, its members that
 * still exist by name and npub (by npub alone where `agents` has no name),
 * and the team's instructions. */
export function teamPrompt(
  teams: readonly Team[],
  agents: readonly Readonly<{ pubkey: string; name?: string }>[],
  self: string,
) {
  const names = new Map(agents.map((agent) => [agent.pubkey, agent.name]));
  return teams
    .filter((team) => team.members.includes(self))
    .map((team) => {
      const roster = team.members.flatMap((pubkey) => {
        if (!names.has(pubkey)) return [];
        const name = names.get(pubkey);
        const npub = npubEncode(pubkey);
        return [
          `- ${name === undefined ? npub : `${name} (${npub})`}${pubkey === self ? ", you" : ""}`,
        ];
      });
      return [
        "<team>",
        `You are on the team ${JSON.stringify(team.name)}. Its members, you included:`,
        ...roster,
        "Mention a teammate by name, with their npub, to reach them.",
        ...(team.instructions.trim()
          ? [
              "<team-instructions>",
              team.instructions.trim(),
              "</team-instructions>",
            ]
          : []),
        "</team>",
      ].join("\n");
    })
    .join("\n\n");
}

export type Binding = {
  scope: string;
  origin: string;
  viewer: string;
  session: RelaySession;
  /** The community UUID the session's transport read from NIP-11, if any. */
  communityId?: string | undefined;
  /** Aborts when this binding is replaced, so no work outlives its session. */
  controller: AbortController;
  stopLive: () => void;
  connection: Connection;
  /** The channels its agents' watches name that it keeps live, and its stop. */
  attending?: Readonly<{ key: string; stop: () => void }>;
  /** The agents it hears the owner's control frames for, and its stop. */
  controlling?: Readonly<{ key: string; stop: () => void }>;
  /** Its config support while no config channels are up: being checked, the
   * check failed (and when), or the relay has none. */
  support?: "checking" | "unsupported" | Readonly<{ failed: number }>;
};
/** A community the viewer has an agent in, and its session while live. */
export type Bound = {
  relay: RelayData;
  stop: () => void;
  binding?: Binding | undefined;
  /** When its failed connection was last tried again. */
  retried?: number;
  /** Whether its relay is reloading in place. */
  reloading?: true;
  /** Who its last session listened as, and since when. */
  listened?: { viewer: string; scope: string; start: number };
};
/** A saved identity, which is the agent's membership in one community, with
 * that membership's key. */
export type Member = AgentIdentity & Readonly<{ key: AgentKey }>;
/** A change of type, as planned from the agent's settings now. */
export type RetypePlan = Readonly<{
  record: AgentRecord;
  adopted: unknown;
  preview: RetypePreview;
}>;
/** The origin a relay URL or community ID names, if it is a valid one. */
export const originOf = (value: string) => {
  try {
    return communityDestination(value).url;
  } catch {
    return undefined;
  }
};
/** The origin a relay URL or community ID names whatever the relay policy:
 * the identity its keys and synced config are stored under, never permission
 * to connect. */
export const storedOrigin = (value: string) => {
  try {
    return resolveCommunity(value).url;
  } catch {
    return undefined;
  }
};
/** Whether this build's relay policy refuses a relay URL or community ID. */
export const relayBlocked = (value: string) => {
  try {
    communityDestination(value);
    return false;
  } catch (error) {
    return error instanceof RelayPolicyError;
  }
};
/** One of the viewer's kind 30177 agent records. Ones without a `runtime`
 * are earlier agent systems', not shown; replacing one keeps its settings. */
export type Listing = Readonly<{
  pubkey: string;
  name: string;
  picture?: string;
  runtime?: string;
  /** The record as read or written, kept by the next one written. */
  prior?: AgentRecordBody | undefined;
}>;
export const RUNTIME = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
/** The newest record of each agent, read as listings. */
export function listingsOf(events: readonly EventData[], viewer: string) {
  const heads = new Map<string, EventData>();
  for (const event of events) {
    const d = event.tags.find((tag) => tag[0] === "d")?.[1] ?? "";
    if (event.kind === 30177 && event.pubkey === viewer)
      heads.set(d, newer(heads.get(d), event));
  }
  const listings: Listing[] = [];
  for (const [pubkey, event] of heads) {
    if (!/^[0-9a-f]{64}$/.test(pubkey)) continue;
    const runtime = event.tags.find((tag) => tag[0] === "runtime")?.[1] ?? "";
    let body: unknown = null;
    try {
      body = JSON.parse(event.content);
    } catch {}
    const content =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const name = typeof content.name === "string" ? content.name.trim() : "";
    const picture = recordPicture(content.picture);
    listings.push(
      Object.freeze({
        pubkey,
        name,
        ...(picture ? { picture } : {}),
        ...(RUNTIME.test(runtime) ? { runtime } : {}),
        prior: { content, tags: event.tags },
      }),
    );
  }
  return freezeArray(listings);
}
/** A picture as a record carries it: an HTTPS image URL, never inline data. */
export const recordPicture = (value: unknown) => {
  const source = avatarSource(value);
  return source?.startsWith("https:") ? source : undefined;
};
/** A proposed picture as a record carries it; refuses any other. */
export const proposedPicture = (value: string | undefined) => {
  if (value === undefined) return undefined;
  const picture = recordPicture(value);
  if (!picture) throw new Error("Propose an HTTPS image URL as the picture");
  return picture;
};
/** The `wss://` URL of a community, as agents and their providers know it. */
export const wssOf = (origin: string) =>
  relayOrigin(origin).replace(/^https:/, "wss:");

/** Each agents service's runners. Not a field: cordis hands plugins a proxy
 * that reads any data property, and the runners make run handles that hold
 * host-only capabilities such as the device settings registry. Not `#private`
 * either: methods a plugin calls run with cordis's proxy as `this`. */
export const agentRunners = new WeakMap<object, AgentRunners>();
export const runnersOf = (service: object): AgentRunners => {
  const self =
    (Reflect.get(service, symbols.original) as object | undefined) ?? service;
  const runners = agentRunners.get(self);
  if (!runners) throw new Error("This agents service has no runners");
  return runners;
};

/** An old Buzz team's copy for one owner in one community (`scope`), the same
 * from every import. */
export async function importedTeamId(team: OldTeam, scope: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${team.id}\n${scope}`),
  );
  return `beta-${bytesToHex(new Uint8Array(digest))}`;
}

/** As harness Delete does: leaves every channel, then archives the identity so
 * it drops out of member lists and mention suggestions. Rejects unless each is
 * confirmed. */
export async function leaveCommunity(
  session: RelaySession,
  pubkey: string,
  signal: AbortSignal,
  leave: (channelId: string) => Promise<unknown>,
  owner?: OwnerConsent,
) {
  await removeAgentFromChannels(session, pubkey, signal, leave);
  await archiveAgent(session, pubkey, signal, owner);
}
/** `text` ending as a sentence, to go inside a longer message. */
export function sentence(text: string) {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
/** After a finished Delete, rereads the shared agent choices, superseding any
 * read begun before it, so their inventory no longer offers it; then forgets
 * it as the main agent so the next available one is saved in its place. */
export async function handOnMainAgent(session: RelaySession, pubkey: string) {
  await session.agentChoices.refresh(true, { fresh: true });
  forgetDefaultAgent(pubkey);
  await clearDeletedDefaultAgent(session, session.scope, pubkey);
}
/** Settles once the session's channel list is discovered; rejects when its
 * discovery fails or `signal` aborts. */
export function listed(
  channels: RelaySession["channels"],
  signal: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    let off = () => {};
    const check = () => {
      const { status } = channels.list();
      if (!signal.aborted && (status === "idle" || status === "loading"))
        return;
      off();
      signal.removeEventListener("abort", check);
      if (signal.aborted) reject(signal.reason);
      else if (status === "ready") resolve();
      else reject(new Error("Channels are not discovered yet."));
    };
    signal.addEventListener("abort", check, { once: true });
    off = channels.subscribeList(check);
    check();
  });
}

/** The membership's community, as its owner knows it. */
/** The origin of the agent's home community, as native saved it on the row:
 * the community it was first in, where its membership's key is its pubkey. */
export function homeOf(row: Pick<AgentIdentity, "relay" | "home">) {
  const relay = row.home ?? row.relay;
  return storedOrigin(relay) ?? relay;
}
/** A synced team change that stopped, as its owner reads it. */
export function teamOutcome(
  result: TeamResult,
  name: (pubkey: string) => string,
) {
  const list = (pubkeys: readonly string[]) => pubkeys.map(name).join(", ");
  return [
    result.error,
    result.added.length && `Added ${list(result.added)}.`,
    result.removed.length && `Removed ${list(result.removed)}.`,
    result.failed && `Stopped at ${name(result.failed)}.`,
    result.skipped.length && `Not tried: ${list(result.skipped)}.`,
    result.uncertain
      ? "The last change had no answer and may still take effect; reopen the team to see where it stands."
      : (result.added.length || result.removed.length) &&
        "Reopen the team to continue.",
  ]
    .filter(Boolean)
    .join(" ");
}
export const MOVING = "This team is moving to its community; try again shortly";
/** A move found a different copy of the team already in its community. */
export class TeamConflict extends Error {}
export function hostOf({ relay }: Pick<AgentIdentity, "relay">) {
  return originOf(relay) ? new URL(relay).host : relay;
}
export function stillArchived(name: string) {
  return `${name} is still archived in this community, so it stays out of member lists and mentions there.`;
}
/** Unarchives an identity the owner may, as re-import does for one a Delete's
 * cleanup archived. False when it stays archived. */
export async function unarchive(
  archives: RelaySession["archives"],
  pubkey: string,
): Promise<boolean> {
  // The archive cache is not live; this needs a read started now.
  await archives.ensure();
  await archives.refresh();
  // A community without archives cannot have archived it. A session closed
  // meanwhile reads as "unknown" below, never as nothing to unarchive.
  if (!archives.supported) return true;
  const state = archives.state(pubkey);
  if (state === "not-archived") return true;
  // An unfinished read says nothing, least of all "not archived".
  if (state === "unknown") throw new Error("Archive state is unknown");
  const signal = AbortSignal.timeout(20_000);
  if (!archives.writable) return false;
  if (!(await archives.consent(pubkey, signal))) {
    // A session closed during the check also refuses; that settles nothing.
    if (archives.state(pubkey) === "unknown")
      throw new Error("Archive check was interrupted");
    return false;
  }
  await archives.request("unarchive", pubkey, signal);
  return true;
}

/** What History says of a revert's save. */
export function revertOutcome(result: Saved): RevertOutcome {
  switch (result.status) {
    case "saved":
    case "accepted-unavailable":
      return { status: "accepted" };
    case "unknown":
      return { status: "uncertain", message: result.message };
    default:
      return { status: "refused", message: saveProblem(result) };
  }
}
/** What a synced side's Save that didn't save tells the editor. */
export function saveProblem(result: Saved) {
  switch (result.status) {
    case "conflict":
    case "superseded":
      return "This config changed elsewhere; your edit is kept. Reopen to see the current version.";
    case "accepted-unavailable":
      return "Saved, but the current version couldn't be read back.";
    case "unknown":
      return `It may or may not have saved: ${result.message}`;
    case "refused":
      return result.message;
    default:
      return "";
  }
}

/** The agent type a synced settings head is for. */
export function settingsType(head: RelayEvent) {
  const { agentType } = headFields(head);
  return typeof agentType === "string" ? agentType : undefined;
}
/** Whether a running agent's view still shows `config` and `base`: a fresh
 * synced copy equal to the shown one keeps the view. */
export const sameConfig = (prior: Agent, config: unknown, base?: ConfigBase) =>
  (prior.config === config ||
    JSON.stringify(prior.config) === JSON.stringify(config)) &&
  JSON.stringify(prior.configBase) === JSON.stringify(base);

/** Whether a synced copy has a local team's name, instructions and members. */
export function sameTeam(copy: Team, local: Team) {
  return (
    copy.name === local.name &&
    copy.instructions === local.instructions &&
    copy.members.length === local.members.length &&
    local.members.every((pubkey) => copy.members.includes(pubkey))
  );
}

/** The NIP-AP channels this session's viewer made: an agent's attention
 * channel is found from its owner, the one who made it (Find). */
export function attentionChannels(binding: Binding) {
  const { session } = binding;
  if (!session.relayAuthor) return undefined;
  return createConfigChannels(session, binding.viewer, {
    read:
      session.snapshotRead ??
      (() => Promise.reject(new Error("Relay reads are unavailable"))),
    relayAuthor: session.relayAuthor,
  });
}
