import {
  type Args,
  REPO_PAGES,
  type Reply,
  checkLength,
  has,
  keys,
  list,
  optionsOf,
  tag,
  text,
  unread,
  unseen,
  until,
} from "./args";
import type { BuzzClient, BuzzEvent, Template } from "../client";
import type { RelayEvent } from "../../features/relay/events";
import type { Tools } from "./channels";
import { archiveDeadline } from "./names";
import { attestedOwner } from "../../features/agents/owner-attestation";
import { channelIdentity } from "../../features/relay/channel-labels";
import { checkCodeBlocks } from "../code-blocks";
import { contextTags } from "../../features/relay/context-size";
import {
  lifecycleChannelId,
  lifecycleTemplate,
} from "../../features/relay/channel-lifecycle-protocol";
import { verifiedSubthreadReplyAnchors } from "../../features/relay/subthread";

// Helpers shared by the tool handlers: posting, repositories, canvases and channel lifecycle.

export type Handler = (tools: Tools, args: Args) => Promise<Reply>;

/** Whether a message in `channel`, in the thread `root` or at the top level
 * when undefined, is in the calling session's own conversation: its channel
 * when the session is the whole channel, otherwise its thread. Unsure is no. */
function ownConversation(
  { client, context }: Tools,
  channel: string,
  root: string | undefined,
) {
  if (channel !== context.channel) return false;
  if (context.wholeChannel) return true;
  if (context.root) return root === context.root;
  // With no thread, the session is the channel, apart from threads that
  // the host says have, or may have, sessions of their own.
  return (
    root === undefined ||
    !client.threadsApart ||
    client.threadsApart(channel) === false
  );
}

/** Publishes `args`' text, files and mentions as a message in `channel`,
 * with `thread`'s e-tags and any `extra` tags. In the thread `root`, or at
 * the top level when undefined: a message in the session's own conversation
 * carries its context size, which measures no other. */
export async function post(
  tools: Tools,
  channel: string,
  args: Args,
  thread: readonly string[][],
  extra: readonly string[][],
  root: string | undefined,
) {
  const paths = list(args.files);
  const body = (await tools.body(args, !paths.length)) ?? "";
  // Refuse an overlong message or invalid code block before uploading its files.
  checkLength(args.audience as "everyone" | "details" | "agents", body);
  await checkCodeBlocks(body);
  const offered = optionsOf(args);
  // Uploads come after every refusal; their links name no one.
  // One deadline bounds every relay read the recipients need, so a stalled
  // relay delays a send once, not once per read.
  const deadline = archiveDeadline();
  const mentions = await tools.mentions(
    channel,
    body,
    list(args.mentions),
    deadline,
  );
  // The runner suppresses every relay event authored by this agent. A post
  // receipt must not suggest that a self-mention scheduled another session.
  if (mentions.includes(tools.client.pubkey))
    throw new Error(
      "Self-mentions do not wake your other sessions. Nothing was posted. Use self_handoff with channel, text, and thread outside a Solo chat.",
    );
  const warning = await tools.unarchived(
    mentions,
    "Nothing was posted.",
    deadline,
  );
  const files = await tools.attach(paths);
  const content = `${body}${files.links}`;
  const template: Template = {
    kind: 9,
    content,
    tags: [
      ["h", channel],
      ...thread,
      ...mentions.map((pubkey) => ["p", pubkey]),
      ...files.tags,
      ...(await tools.emoji(content)),
      ...extra,
      ...offered,
      ...(ownConversation(tools, channel, root)
        ? contextTags(tools.client.contextTokens?.())
        : []),
    ],
  };
  // The runner can reuse this ancestry result without another relay read.
  if (
    root &&
    root === tools.context.root &&
    tools.context.sourceRoot &&
    channel === tools.context.channel
  )
    verifiedSubthreadReplyAnchors.set(template, root);
  const event = await (files.managedAttachments.length
    ? tools.client.publish(template, {
        managedAttachments: files.managedAttachments,
      })
    : tools.client.publish(template));
  return `sent ${event.id}${warning}`;
}

/** The repositories bound to `channel` by its owners and admins or their
 * agents, and whether every announcement naming it was read. Git access
 * follows a repository's first `buzz-channel` tag, which anyone may set, so
 * only those that name it first and that it trusts. `strong` reads from the
 * relay's writer, never a replica that may lag a just-accepted write. */
export async function repos(tools: Tools, channel: string, strong: boolean) {
  const bound: BuzzEvent[] = [];
  let cursor = {};
  let complete = false;
  for (let page = 0; page < REPO_PAGES && !complete; page++) {
    const events = await tools.client.query([
      {
        kinds: [30617],
        "#buzz-channel": [channel],
        limit: 100,
        ...(strong ? { consistency: "strong" } : {}),
        ...cursor,
      },
    ]);
    bound.push(
      ...events.filter((event) => tag(event, "buzz-channel") === channel),
    );
    complete = events.length < 100;
    // The relay's cursor: at or before `until`, after `before_id` at a tie.
    const last = events.at(-1);
    if (last) cursor = { until: last.created_at, before_id: last.id };
  }
  const trusted = await Promise.all(
    bound.map(async (event) =>
      leads(tools, channel, event.pubkey, await attestedOwner(event)),
    ),
  );
  return { found: bound.filter((_, index) => trusted[index]), complete };
}

/** Announces repository `name` for `channel`, protected, once every check
 * passes, and confirms the relay now binds it there. */
export async function start(tools: Tools, channel: string, name: string) {
  const { client } = tools;
  const { found, complete } = await repos(tools, channel, true);
  if (found.length) throw new Error("This channel already has a repository.");
  if (!complete)
    throw new Error(
      "This channel's repositories could not all be read, so none was started; try again.",
    );
  if (!(await tools.metadata(channel))) throw unseen(channel);
  // Announcing it again would move it, history and all, to this channel.
  const coordinate = {
    kinds: [30617],
    authors: [client.pubkey],
    "#d": [name],
    limit: 1,
    consistency: "strong",
  };
  const [mine] = await client.query([coordinate]);
  if (mine) throw new Error(`You already have a repository named ${name}.`);
  if (!(await leads(tools, channel, client.pubkey, client.owner)))
    throw new Error(
      "Only a channel's owner or an admin, or their agent, can start its repository.",
    );
  // Members may push; no one may rewrite or delete a branch, nested or not.
  const created = await client.publish({
    kind: 30617,
    content: "",
    tags: [
      ["d", name],
      ["name", name],
      ["buzz-channel", channel],
      ["buzz-protect", "refs/heads/**", "no-force-push", "no-delete"],
    ],
  });
  let current: BuzzEvent | undefined;
  try {
    [current] = await client.query([coordinate]);
  } catch (error) {
    throw new Error(`${name} was announced, but ${unread(error).message}`);
  }
  if (current?.id !== created.id || tag(current, "buzz-channel") !== channel)
    throw new Error(`${name} was announced, but the relay binds it elsewhere.`);
  return created;
}

/** The repository's URL and a Git command with its headers, one per line. */
export async function access(
  gitAuth: NonNullable<BuzzClient["gitAuth"]>,
  event: BuzzEvent,
) {
  const { url, header } = await gitAuth(event.pubkey, tag(event, "d") ?? "");
  return [
    `${tag(event, "name") ?? tag(event, "d")}: ${url}`,
    "For the next 60 seconds, pass these headers to each git command (call again for a new one; never save it):",
    `git ${header
      .split("\n")
      .map((line) => `-c http.${url}.extraHeader='${line}' `)
      .join("")}clone ${url}`,
  ].join("\n");
}

/** Whether `author`, or the `owner` it acts for, is an owner or admin of
 * `channel`. */
async function leads(
  tools: Tools,
  channel: string,
  author: string,
  owner: string | undefined,
) {
  return (await tools.members(channel)).some(
    (member) =>
      (member.role === "owner" || member.role === "admin") &&
      (member.pubkey === author || member.pubkey === owner),
  );
}

/** The channel's newest canvas, once the channel is known to be visible.
 * Read from the writer, as the app does, so its version is the real head. */
export async function canvas(tools: Tools, channel: string) {
  const [head] = await tools.client.query([
    { kinds: [40100], "#h": [channel], limit: 1, consistency: "strong" },
  ]);
  if (!head && !(await tools.metadata(channel))) throw unseen(channel);
  return head;
}

/** Makes lifecycle change `action` to the `channel` argument. The relay can
 * accept a change it then fails to make, so it is reported only once the
 * channel shows it. */
export async function lifecycle(
  tools: Tools,
  args: Args,
  action: "join" | "leave" | "archive" | "unarchive" | "delete",
) {
  const { client } = tools;
  const channel = target(tools, args);
  const { kind, content, tags } = lifecycleTemplate(action, channel);
  if (action === "leave") await refuseOwnConfigChannel(tools, channel);
  await client.publish({ kind, content, tags });
  const shown = async () => {
    if (action === "join" || action === "leave")
      return (
        (await tools.roster(channel)).some(
          (member) => member.pubkey === client.pubkey,
        ) ===
        (action === "join")
      );
    const metadata = await tools.metadata(channel);
    if (action === "delete") return !metadata;
    return !!metadata && has(metadata, "archived") === (action === "archive");
  };
  const done = {
    join: "joined",
    leave: "left",
    archive: "archived",
    unarchive: "unarchived",
    delete: "deleted",
  };
  const now = await until(shown, Boolean).catch(unread);
  if (now === true) return `${done[action]} ${channel}`;
  return `The community accepted ${action} but ${now ? now.message : "does not show it yet"}.`;
}

/** Adds or removes `pubkeys`, each tried on its own; a throw when none
 * changed. */
export async function changeMembers(
  tools: Tools,
  args: Args,
  change: "add" | "remove",
  role?: string,
) {
  const channel = target(tools, args);
  const pubkeys = keys(args, "pubkeys");
  if (!pubkeys.length) throw new Error("pubkeys is required.");
  lifecycleChannelId(channel);
  if (pubkeys.includes(tools.client.pubkey))
    throw new Error("For yourself, use channel_join or channel_leave.");
  if (pubkeys.length > 50)
    throw new Error("Change at most 50 members at a time.");
  await refuseOwnConfigChannel(tools, channel);
  const { lines, changed } = await tools.change(
    channel,
    change === "add" ? pubkeys : [],
    change === "remove" ? pubkeys : [],
    role,
  );
  if (!changed) throw new Error(lines.join("\n"));
  return lines.join("\n");
}

/** NIP-AP "Config channels": the agent never changes the roster of its own
 * config or attention channel, or leaves it; only its owner does. The relay
 * lets a member add keys and leave, so the tools refuse. (It already refuses
 * a member's archive or delete.) Labels prove nothing, so a channel that only
 * looks like one is refused too. */
async function refuseOwnConfigChannel(tools: Tools, channel: string) {
  const metadata = await tools.metadata(channel);
  if (!metadata) return;
  const { type, labels } = channelIdentity(metadata as RelayEvent);
  if (
    type === "system" &&
    labels.includes(tools.client.pubkey) &&
    labels.some(
      (label) => label === "agent-config" || label === "agent-attention",
    )
  )
    throw new Error(
      "This is your own config or Attention channel. Only your owner manages it.",
    );
}

/** The `channel` argument, or the current channel only when it is left out. */
export function target(tools: Tools, args: Args) {
  if (args.channel === undefined) {
    if (!tools.context.channel) throw new Error("channel is required here.");
    return tools.context.channel;
  }
  const channel = text(args.channel);
  if (!channel) throw new Error("channel must be a channel ID.");
  return channel;
}
