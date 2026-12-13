// The owner's sidebar Workspaces, for their agents that run on a buzz-host
// machine: upstream's workspace tools reach only agents this app runs. An
// agent's request waits on its machine, signed with the agent's key; this app
// takes it over the machine's connection, does it with the stores the sidebar
// uses, and answers. Nothing is published to the relay for it.
import { communityDestination } from "../../features/communities/destination";
import { attestedOwner } from "../../features/agents/owner-attestation";
import {
  remoteMachinesSnapshot,
  subscribeRemoteMachines,
  type RemoteMachine,
} from "../../features/agents/remote-machines";
import { emptyLineup } from "../../features/channel-templates/model";
import { prepareSoloMove } from "../../features/channel-navigation/solo-navigation";
import { channelIdentity } from "../../features/relay/channel-labels";
import { openMetadata } from "../../features/relay/discovery";
import { eventDto, hasTag, tag } from "../../features/relay/events";
import {
  workspaceSectionOrder,
  type SidebarGroups,
} from "../../features/relay/sidebar-preferences";
import { validSidebarSectionIcon } from "../../features/relay/sidebar-edits";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { regionLabels } from "../../features/solo/region-labels";
import {
  projectTemplate,
  projectTemplateId,
  templateEntry,
  workspaceCanvas,
} from "../../features/solo/workspace";
import type { MachineClient } from "./machine-services";

const REQUEST_KIND = 27235;
const PURPOSE = "buzz-host:workspaces";
/** As long as a machine keeps a request for an app that is closed. */
const MAX_AGE_S = 8 * 24 * 3600;
const POLL_MS = 25_000;
const READ_MS = 10_000;
const RETRY_MS = 30_000;
/** Between tries of a machine whose buzz-host has no such method yet, or
 * that no longer gives this app admin access. */
const OLD_HOST_MS = 10 * 60_000;

type Named = Readonly<{ id: string; name: string }>;
type Answer =
  | Readonly<{ status: "listed"; workspaces: readonly Named[] }>
  | Readonly<{ status: "created" | "exists" | "filed"; workspace: Named }>
  | Readonly<{ status: "kept" | "removed" | "ordered" }>
  | Readonly<{ status: "renamed"; workspace: Named }>;
type Ask =
  | Readonly<{ op: "list"; channel: string }>
  | Readonly<{
      op: "create";
      name: string;
      icon?: string;
      folders?: string[];
      instructions?: string;
    }>
  | Readonly<{ op: "file"; channel: string; workspace: string; keep?: true }>
  // `proof`: the agent's own signed request that created the Workspace.
  | Readonly<{ op: "rename"; workspace: string; name: string; proof: unknown }>
  | Readonly<{ op: "remove"; workspace: string; proof: unknown }>
  | Readonly<{
      op: "order";
      workspaces: readonly string[];
      proofs: readonly unknown[];
      at?: "top" | "bottom";
    }>;

/** The Workspace a request creates: the request's own signed ID, so two of the
 * owner's apps, or a second try, make one, and a request can't name one of the
 * owner's. */
const workspaceId = (eventId: string) =>
  eventId.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");

/** A request that trying again cannot help. */
class Refused extends Error {}

function refuse(message: string): never {
  throw new Refused(message);
}

const origin = (url: string | undefined) => {
  try {
    return url && communityDestination(url).url;
  } catch {
    return undefined;
  }
};
const named = ({ id, name }: Named): Named => ({ id, name });
const sameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** The request in `raw`, once it is proven to come from an agent that
 * `session`'s user owns: the agent signed it, and the user's own key signed
 * the attestation it carries. What the machine says about it is no proof. */
async function readAsk(raw: unknown, session: RelaySession, community: string) {
  const bad = "This request couldn't be verified.";
  let event: ReturnType<typeof eventDto>;
  try {
    event = eventDto(raw);
  } catch {
    return refuse(bad);
  }
  const age = Date.now() / 1000 - event.created_at;
  if (
    event.kind !== REQUEST_KIND ||
    tag(event, "u") !== PURPOSE ||
    !origin(community) ||
    origin(tag(event, "relay")) !== origin(community) ||
    age > MAX_AGE_S ||
    age < -600
  )
    refuse(bad);
  const owner = await attestedOwner(event);
  if (!owner || owner !== session.viewer)
    refuse("Only its owner's agents can use someone's Workspaces.");
  try {
    const ask = JSON.parse(event.content) as Ask;
    return { agent: event.pubkey, id: workspaceId(event.id), ask };
  } catch {
    return refuse(bad);
  }
}

/** The Workspace `proof` made, if it is `agent`'s own create request in this
 * community: an agent changes only the Workspaces it made. A Workspace's ID
 * comes from its creating request's, so nothing else proves it. */
function madeBy(proof: unknown, agent: string, community: string) {
  try {
    const event = eventDto(proof);
    const ask = JSON.parse(event.content) as { op?: unknown };
    return event.kind === REQUEST_KIND &&
      event.pubkey === agent &&
      tag(event, "u") === PURPOSE &&
      origin(tag(event, "relay")) === origin(community) &&
      ask?.op === "create"
      ? workspaceId(event.id)
      : undefined;
  } catch {
    return undefined;
  }
}

const notYours =
  "Only a Workspace you created can be changed: your owner can change the others in their sidebar.";

async function saved(session: RelaySession): Promise<SidebarGroups> {
  const preferences = session.sidebarPreferences;
  await preferences.refresh();
  const { status, cached, data, error } = preferences.snapshot();
  if (status !== "ready" || cached || !preferences.writable)
    throw new Error(error ?? "Workspaces are unavailable.");
  return data ?? { sections: [], assignments: {} };
}

/** The relay's own metadata and roster of a conversation, read as the owner. */
async function conversation(session: RelaySession, id: string) {
  const author = session.relayAuthor;
  if (!session.snapshotRead || !author)
    throw new Error("Workspaces are unavailable.");
  const events = await session.snapshotRead(
    [
      {
        kinds: [39000, 39002],
        authors: [author],
        "#d": [id],
        limit: 2,
        consistency: "strong",
      },
    ],
    { signal: AbortSignal.timeout(READ_MS) },
  );
  const find = (kind: number) =>
    events.find(
      (event) =>
        event.kind === kind &&
        event.pubkey === author &&
        tag(event, "d") === id,
    );
  return { metadata: find(39000), roster: find(39002) };
}

/** Whether everyone in a chat is the owner or an agent of theirs, so that
 * Workspace names told there stay with the owner. */
async function ownersOnly(session: RelaySession, agent: string, id: string) {
  const { metadata, roster } = await conversation(session, id);
  if (!metadata || openMetadata(metadata) || !roster) return false;
  const own = () =>
    new Set([
      session.viewer,
      agent,
      ...session.agentChoices
        .snapshot()
        .identities.flatMap((choice) =>
          choice.sharedBy ? [] : [choice.pubkey],
        ),
    ]);
  const members = roster.tags.flatMap(([name, key]) =>
    name === "p" && key ? [key] : [],
  );
  if (members.every((key) => own().has(key))) return true;
  await session.agentChoices.refresh();
  const owned = own();
  return members.every((key) => owned.has(key));
}

async function list(
  session: RelaySession,
  agent: string,
  ask: Extract<Ask, { op: "list" }>,
): Promise<Answer> {
  if (!(await ownersOnly(session, agent, ask.channel)))
    refuse(
      "Other people can read this chat, and Workspace names are private to your owner. They can ask in a chat with only their agents.",
    );
  return {
    status: "listed",
    workspaces: (await saved(session)).sections.map(named),
  };
}

async function create(
  session: RelaySession,
  id: string,
  ask: Extract<Ask, { op: "create" }>,
): Promise<Answer> {
  const { icon } = ask;
  const name = ask.name.trim();
  if (!name || name.length > 80)
    refuse("A Workspace's name is 1 to 80 characters.");
  if (icon && !validSidebarSectionIcon(icon)) refuse("Invalid icon.");
  const workspace = { id, name };
  const canvas = (() => {
    try {
      return workspaceCanvas({
        folders: ask.folders ?? [],
        canvas: ask.instructions ?? "",
      });
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
  })();
  if (canvas && !session.channelKit.available)
    refuse("This community can't save a Workspace's folders and instructions.");
  const { sections } = await saved(session);
  // Asked again after a lost answer, or on another device: carry on with it.
  const started = sections.some((section) => section.id === id);
  if (!started) {
    const existing = sections.find((section) => sameName(section.name, name));
    if (existing) return { status: "exists", workspace: named(existing) };
    await session.sidebarPreferences.createSection({
      id,
      name,
      ...(icon ? { icon } : {}),
    });
  }
  if (canvas) {
    const template = projectTemplate(
      session.scope,
      await projectTemplateId(id),
      name,
      { ...emptyLineup(), canvas },
    );
    await session.channelKit.refresh();
    const kit = session.channelKit.snapshot();
    if (kit.status !== "ready")
      throw new Error(
        kit.error ??
          `“${name}” was created, but its folders and instructions weren't saved.`,
      );
    if (!templateEntry(kit.entries, template.id))
      await session.channelKit.save(template, undefined);
  }
  return { status: "created", workspace };
}

async function file(
  session: RelaySession,
  ask: Extract<Ask, { op: "file" }>,
): Promise<Answer> {
  const { channel } = ask;
  const { sections, assignments } = await saved(session);
  const matches = sections.filter((section) => section.id === ask.workspace);
  if (!matches.length)
    matches.push(
      ...sections.filter((section) => sameName(section.name, ask.workspace)),
    );
  const [workspace] = matches;
  if (!workspace) return refuse(`No Workspace is called “${ask.workspace}”.`);
  if (matches.length > 1)
    refuse(`More than one Workspace is called “${ask.workspace}”. Use its ID.`);
  const current = sections.find(({ id }) => id === assignments[channel]);
  if (current?.id === workspace.id)
    return { status: "filed", workspace: named(workspace) };
  // Where the owner put a new chat themselves wins.
  if (current && ask.keep) return { status: "kept" };
  const { metadata, roster } = await conversation(session, channel);
  const viewer = session.viewer ?? "";
  if (
    !metadata ||
    !(openMetadata(metadata) || (roster && hasTag(roster, "p", viewer)))
  )
    return refuse("Your owner can't see this conversation.");
  const region =
    prepareSoloMove(session, channel) ??
    (regionLabels(channelIdentity(metadata).labels).length
      ? "This chat is managed by its region."
      : undefined);
  if (region) refuse(region);
  try {
    await session.sidebarPreferences.assign(channel, workspace.id);
  } catch (error) {
    // The owner didn't make this move, so their sidebar shows no failed one.
    session.sidebarPreferences.dismissMoveError(channel);
    throw error;
  }
  return { status: "filed", workspace: named(workspace) };
}

async function rename(
  session: RelaySession,
  agent: string,
  community: string,
  ask: Extract<Ask, { op: "rename" }>,
): Promise<Answer> {
  const name = String(ask.name ?? "").trim();
  if (!name || name.length > 80)
    refuse("A Workspace's name is 1 to 80 characters.");
  if (madeBy(ask.proof, agent, community) !== ask.workspace) refuse(notYours);
  const workspace = (await saved(session)).sections.find(
    ({ id }) => id === ask.workspace,
  );
  if (!workspace) refuse("That Workspace is no longer in the sidebar.");
  if (workspace.name !== name)
    await session.sidebarPreferences.renameSection(workspace.id, name);
  return { status: "renamed", workspace: { id: workspace.id, name } };
}

async function remove(
  session: RelaySession,
  agent: string,
  community: string,
  ask: Extract<Ask, { op: "remove" }>,
): Promise<Answer> {
  if (madeBy(ask.proof, agent, community) !== ask.workspace) refuse(notYours);
  const { sections } = await saved(session);
  // Asked again after a lost answer, or done on another device.
  if (!sections.some(({ id }) => id === ask.workspace))
    return { status: "removed" };
  // As the sidebar's own Remove: its chats go back to their usual sections.
  await session.sidebarPreferences.removeSection(ask.workspace);
  return { status: "removed" };
}

async function order(
  session: RelaySession,
  agent: string,
  community: string,
  ask: Extract<Ask, { op: "order" }>,
): Promise<Answer> {
  const ids = Array.isArray(ask.workspaces) ? ask.workspaces.map(String) : [];
  const proofs = Array.isArray(ask.proofs) ? ask.proofs : [];
  if (!ids.length || ids.length > 20 || new Set(ids).size !== ids.length)
    refuse("List 1 to 20 Workspaces, each once.");
  if (proofs.length > ids.length) refuse(notYours);
  // Each proof is checked once.
  const proven = new Set(
    proofs.map((proof) => madeBy(proof, agent, community)),
  );
  if (ids.some((id) => !proven.has(id))) refuse(notYours);
  const data = await saved(session);
  if (ids.some((id) => !data.sections.some((section) => section.id === id)))
    refuse("One of these Workspaces is no longer in the sidebar.");
  // Older layouts order only Workspaces, not the sidebar's own sections.
  if (!Array.isArray(data.sectionOrder))
    refuse("Your owner's sidebar order can't be changed from here yet.");
  const current = workspaceSectionOrder(data);
  const moved = ids.map((id) => `group:${id}`);
  const others = current.filter(
    (key) => key.startsWith("group:") && !moved.includes(key),
  );
  // The Workspaces take the places Workspaces had; the sidebar's own
  // sections stay where the owner put them.
  const groups =
    ask.at === "bottom" ? [...others, ...moved] : [...moved, ...others];
  const full = current.map((key) =>
    key.startsWith("group:") ? (groups.shift() ?? key) : key,
  );
  if (full.some((key, index) => key !== current[index]))
    await session.sidebarPreferences.reorderSections(moved[0] ?? "", full);
  // No names: the agent may be asking where others can read.
  return { status: "ordered" };
}

/** Does one waiting request as `session`'s user, if an agent of theirs made it. */
export async function answerAsk(
  raw: unknown,
  session: RelaySession,
  community: string,
): Promise<Answer | Readonly<{ error: string; retry?: true }>> {
  try {
    const { agent, id, ask } = await readAsk(raw, session, community);
    switch (ask.op) {
      case "list":
        return await list(session, agent, ask);
      case "create":
        return await create(session, id, ask);
      case "file":
        return await file(session, ask);
      case "rename":
        return await rename(session, agent, community, ask);
      case "remove":
        return await remove(session, agent, community, ask);
      case "order":
        return await order(session, agent, community, ask);
      default:
        return refuse("This version of Buzz doesn't know this request.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return error instanceof Refused
      ? { error: message }
      : { error: message, retry: true };
  }
}

/** Machines that are the user's own. Whoever runs a machine holds its agents'
 * keys, so one joined as a guest could ask in their agents' names. */
const own = (machine: RemoteMachine) =>
  machine.role !== "guest" && !machine.token.startsWith("bhg_");

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

/** Answers each machine's waiting requests while the app is open. */
export function startAgentWorkspaces({
  relay,
  client,
}: Readonly<{ relay: RelayData; client: MachineClient }>): () => void {
  const watches = new Map<string, AbortController>();

  async function watch(machineId: string, signal: AbortSignal) {
    while (!signal.aborted) {
      const {
        status,
        cached,
        viewer,
        origin: community,
        session,
      } = relay.snapshot();
      if (status !== "ready" || cached || !viewer || !community) {
        await pause(5_000, signal);
        continue;
      }
      try {
        const reply = (await client.call(
          "workspaces.next",
          { owner: viewer, community, waitMs: POLL_MS },
          { machineId, signal, timeoutMs: POLL_MS + 15_000 },
        )) as {
          request?: { id: string; lease: string; event: unknown } | null;
        };
        const request = reply?.request;
        if (!request) {
          await pause(500, signal);
          continue;
        }
        const result =
          relay.snapshot().session === session
            ? await answerAsk(request.event, session, community)
            : { error: "Your owner switched communities.", retry: true };
        await client.call(
          "workspaces.answer",
          { owner: viewer, id: request.id, lease: request.lease, result },
          { machineId, signal },
        );
      } catch (error) {
        const old = /Unknown method|not permitted/.test(String(error));
        await pause(old ? OLD_HOST_MS : RETRY_MS, signal);
      }
    }
  }

  function sync() {
    const machines = new Map(
      remoteMachinesSnapshot()
        .filter(own)
        .map((machine) => [machine.id, machine]),
    );
    for (const [id, controller] of watches)
      if (!machines.has(id)) {
        controller.abort();
        watches.delete(id);
      }
    for (const id of machines.keys())
      if (!watches.has(id)) {
        const controller = new AbortController();
        watches.set(id, controller);
        void watch(id, controller.signal);
      }
  }

  const stop = subscribeRemoteMachines(sync);
  sync();
  return () => {
    stop();
    for (const controller of watches.values()) controller.abort();
    watches.clear();
  };
}
