import { avatarSource } from "../../shared/avatar-source.ts";
import { newer, type RelayEvent } from "../relay/events.ts";
import type { RelayReader } from "../relay/reader.ts";
import type { AgentLibrary } from "./library.ts";
import { attestedOwner } from "./owner-attestation.ts";

/** An agent another member of this community lets the viewer use. */
export type SharedAgent = AgentLibrary["identities"][number] & {
  /** The member whose kind 30177 record shares it, verified by the agent's
   * own NIP-OA profile. Never the viewer. */
  owner: string;
};

const KEY = /^[0-9a-f]{64}$/;
/** One page of owner records; a community with more lists the newest. */
const RECORDS = 500;
/** Agents verified per read, so one community cannot make this read large. */
const MAX_SHARED = 200;
const AUTHORS_PER_FILTER = 100;

/** Whether an owner's kind 30177 record lets `viewer` talk to its agent:
 * NIP-AP `respond_to` is `anyone`, or `allowlist` naming the viewer. */
export function respondsTo(content: unknown, viewer: string): boolean {
  if (!content || typeof content !== "object" || Array.isArray(content))
    return false;
  const body = content as Record<string, unknown>;
  if (body.respond_to === "anyone") return true;
  return (
    body.respond_to === "allowlist" &&
    Array.isArray(body.respond_to_allowlist) &&
    body.respond_to_allowlist.some(
      (key) => typeof key === "string" && key.toLowerCase() === viewer,
    )
  );
}

/** A relay-side channel-add policy that stops the viewer adding the agent. */
function addBlocked(event: RelayEvent | undefined) {
  if (!event) return false;
  try {
    const policy = (JSON.parse(event.content) as Record<string, unknown>)
      ?.channel_add_policy;
    return policy === "owner_only" || policy === "nobody";
  } catch {
    return false;
  }
}

/**
 * The agents other members share with `viewer`. Each is listed by its owner's
 * newest kind 30177 record (NIP-AP instance state) whose `respond_to` admits
 * the viewer, and only when the agent's newest kind 0 carries a valid NIP-OA
 * attestation by that same owner, as block/buzz's agent directory requires.
 * An agent whose kind 10100 sets `channel_add_policy` to `owner_only` or
 * `nobody` is never listed: the relay would refuse to add it to the chat.
 * Discovery only: it grants nothing, and the agent's host still decides
 * whom it answers.
 */
export async function readSharedAgents(
  reader: RelayReader,
  viewer: string,
  signal: AbortSignal,
): Promise<SharedAgent[]> {
  const records = await reader.read([{ kinds: [30177], limit: RECORDS }], {
    signal,
    priority: "foreground",
  });
  signal.throwIfAborted();
  // Newest record per (owner, agent).
  const heads = new Map<string, RelayEvent>();
  for (const event of records) {
    const agent = event.tags.find((tag) => tag[0] === "d")?.[1];
    if (event.kind !== 30177 || !agent || !KEY.test(agent)) continue;
    const key = `${event.pubkey}:${agent}`;
    heads.set(key, newer(heads.get(key), event));
  }
  const offered = new Map<
    string,
    { owner: string; name: string; avatar?: string }[]
  >();
  for (const [key, event] of heads) {
    const owner = event.pubkey;
    const agent = key.slice(65);
    // The viewer's own agents come from their own inventory.
    if (owner === viewer || agent === viewer) continue;
    let content: unknown;
    try {
      content = JSON.parse(event.content);
    } catch {
      continue;
    }
    if (!respondsTo(content, viewer)) continue;
    const body = content as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) continue;
    const avatar = avatarSource(body.picture);
    offered.set(agent, [
      ...(offered.get(agent) ?? []),
      { owner, name, ...(avatar ? { avatar } : {}) },
    ]);
  }
  const agents = [...offered.keys()].sort().slice(0, MAX_SHARED);
  if (!agents.length) return [];
  const filters = [];
  for (let i = 0; i < agents.length; i += AUTHORS_PER_FILTER) {
    const authors = agents.slice(i, i + AUTHORS_PER_FILTER);
    filters.push({ kinds: [0, 10100], authors, limit: authors.length * 2 });
  }
  const profiles = await reader.read(filters, {
    signal,
    priority: "foreground",
  });
  signal.throwIfAborted();
  const profile = new Map<string, RelayEvent>();
  const policy = new Map<string, RelayEvent>();
  for (const event of profiles) {
    if (!offered.has(event.pubkey)) continue;
    if (event.kind === 0)
      profile.set(event.pubkey, newer(profile.get(event.pubkey), event));
    else if (event.kind === 10100)
      policy.set(event.pubkey, newer(policy.get(event.pubkey), event));
  }
  const shared: SharedAgent[] = [];
  await Promise.all(
    agents.map(async (agent) => {
      const head = profile.get(agent);
      if (!head || addBlocked(policy.get(agent))) return;
      const owner = await attestedOwner(head);
      const record = offered.get(agent)?.find((row) => row.owner === owner);
      if (!owner || owner === viewer || !record) return;
      shared.push({ pubkey: agent, ...record });
    }),
  );
  signal.throwIfAborted();
  return shared.sort(
    (a, b) => a.name.localeCompare(b.name) || a.pubkey.localeCompare(b.pubkey),
  );
}
