import { type BuzzToolName, TOOL_TITLES } from "../tool-titles";
import { LIVE_CANVAS_BYTES } from "../../features/channel-templates/model";
import { MAX_MESSAGE_OPTIONS } from "../../features/relay/message-choices";
import { MIN_COMPACT_AT } from "../../features/agents/compact-at";

// The Buzz tools' names, descriptions and argument schemas, in the order agents see them.

export const ROLES = ["owner", "admin", "member", "guest", "bot"];
const str = { type: "string" } as const;
const strs = { type: "array", items: str } as const;
const workspaceId = {
  ...str,
  description: "Exact ID from workspace_list.",
} as const;
// Shared by send and reply_in_subthread.
const audience = {
  type: "string",
  enum: ["everyone", "details", "agents"],
  description:
    "everyone: a short reply for the people here. details: a longer write-up whose first paragraph, at most 50 words, is shown until opened; send it last. agents: delegating to, asking or answering agents, and low-level progress; people can read it but aren't notified.",
} as const;
const path = {
  type: "string",
  description: "A local file whose text to post or save.",
} as const;
const files = {
  type: "array",
  items: str,
  description: "Local files to attach.",
} as const;
const request = {
  type: "string",
  description:
    "Id of the message that started this turn, which this post answers or works on, even when the reply targets an earlier thread root.",
} as const;
const final = {
  type: "boolean",
  description: "Your last message this turn; ends the turn.",
} as const;
const options = {
  type: "array",
  maxItems: MAX_MESSAGE_OPTIONS,
  description:
    'Up to 4 tap-to-choose buttons inside the message for the person it addresses (a mention, or the DM or Solo chat\'s person). A tap posts no reply: it reacts to your message (kind 7) with the label as its content, a ["choice", <option id>] tag and a p tag naming you, and the message then shows the pick.',
  items: {
    type: "object",
    properties: {
      id: { ...str, description: "1-32 letters, digits, - or _." },
      label: { ...str, description: "Button text, at most 40 characters." },
      style: { type: "string", enum: ["primary", "danger"] },
    },
    required: ["id", "label"],
    additionalProperties: false,
  },
} as const;
/** The channel types a channel list can ask for, as NIP-CL names them. */
export const CHANNEL_TYPES = ["stream", "forum", "dm", "workflow", "system"];
const ttl = {
  type: "integer",
  description: "Seconds without a message before it archives; 0: never.",
} as const;
const joinRole = {
  type: "string",
  enum: ["member", "guest"],
  description:
    "Role for people who join or are added without one. guest on an open channel: anyone reads, only members post.",
} as const;
const tool = (
  name: BuzzToolName,
  description: string,
  properties: Readonly<Record<string, object>>,
  required: readonly string[] = [],
  annotations?: Readonly<{ readOnlyHint: boolean; destructiveHint?: boolean }>,
) => ({
  name: name as string,
  title: TOOL_TITLES[name],
  description,
  inputSchema: {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  },
  ...(annotations ? { annotations } : {}),
});

export type Tool = ReturnType<typeof tool>;

export const TOOLS: readonly Tool[] = [
  tool(
    "buzz_help",
    "Read the bundled guide to using Buzz: chats, communities, identity, agents, and settings.",
    {},
  ),
  tool(
    "agent_types",
    "List installed local agent types available for agent_create.",
    {},
  ),
  tool(
    "agent_create",
    "Submit an unsaved agent-creation draft for your owner to review. Nothing is created until they save it. Use a type key from agent_types; instructions are optional; picture is a local image file for its avatar.",
    { type: str, name: str, instructions: str, picture: str },
    ["type", "name"],
  ),
  tool(
    "agent_update",
    "Submit an unsaved draft of changes to one of your owner's agents, yourself included, for them to review. agent is its pubkey or exact name; type is a key from agent_types; picture is a local image file for its avatar. Supported runtime settings can be proposed for your owner’s local agents in this community. Nothing changes until the owner saves it.",
    {
      agent: str,
      name: str,
      type: str,
      instructions: str,
      picture: str,
      model: { ...str, description: "Model ID; empty follows the default." },
      effort: {
        ...str,
        description: "Thinking level; empty follows the default.",
      },
      scope: { type: "string", enum: ["thread", "channel", "community"] },
      workspace: str,
      voice: {
        ...str,
        description: "Huddle voice ID; empty follows the default.",
      },
      apps: { type: "boolean", description: "Allow Codex apps and plugins." },
      compactAt: {
        ...str,
        description: `Auto-compact threshold in tokens, in multiples of 1000 from ${MIN_COMPACT_AT}. Empty uses the harness default.`,
      },
    },
    ["agent"],
  ),
  tool(
    "agent_read",
    "Read one of your owner's agents here, yourself included: name, type, instructions, sync revision and safe modelSettings. Settings retain saved configured/default/Recommended policy. Types can add resolved current selections with their source, or an unavailable reason. These do not prove an active turn's model. Unreadable or unsupported settings say unavailable. agent is its pubkey or exact name; without it, lists them all.",
    { agent: str },
  ),
  tool(
    "team_read",
    "Read one of your owner's teams here: name, instructions, members, whether it syncs and its current revision. team is its id or exact name; without it, lists them all.",
    { team: str },
  ),
  tool(
    "team_update",
    "Submit an unsaved draft of a new name or instructions for one of your owner's teams, for them to review. team is its id or exact name. Members never change this way. Nothing changes until they save it.",
    { team: str, name: str, instructions: str },
    ["team"],
  ),
  tool(
    "send",
    "Post a message. Without channel, replies in the current thread. A reply goes in its message's thread. To wake yourself in another conversation, use self_handoff; self-mentions are refused, and so are mentions of anyone the relay archived and an @name that wouldn't show as its person's tag; the refusal says what to write.",
    {
      text: str,
      path,
      channel: str,
      reply: str,
      files,
      mentions: strs,
      audience,
      request,
      final,
      options,
    },
    ["audience"],
  ),
  tool(
    "reply_in_subthread",
    "Reply under a specific message, nested in a subthread below it rather than in the main thread. Use when asked to reply in a subthread, or to keep a side discussion under the message it is about. Takes send's text, path, files, mentions, audience, request, final and options, and refuses what send refuses; the channel is the parent's.",
    {
      parent: { ...str, description: "Id of the message to reply under" },
      text: str,
      path,
      files,
      mentions: strs,
      audience,
      request,
      final,
      options,
    },
    ["parent", "audience"],
  ),
  tool(
    "self_handoff",
    "Queue work for yourself in another conversation. Use this instead of sending yourself a mention. The receipt confirms queue admission, not execution or completion. thread: any of its messages, outside a Solo chat.",
    { channel: str, thread: str, text: str },
    ["channel", "text"],
  ),
  tool("edit", "Edit your message.", { id: str, text: str }, ["id", "text"]),
  tool(
    "delete",
    "Delete one of your own messages: only the message with this id, never another author's.",
    { id: str },
    ["id"],
    { readOnlyHint: false, destructiveHint: true },
  ),
  tool(
    "react",
    "React to a message.",
    { id: str, emoji: str, off: { type: "boolean" } },
    ["id", "emoji"],
  ),
  tool(
    "pin",
    "Pin a message to its channel for everyone; off unpins it.",
    { id: str, off: { type: "boolean" } },
    ["id"],
  ),
  tool("read", "Read a thread (default: current) or a channel's latest.", {
    channel: str,
    thread: str,
    message_url: {
      type: "string",
      description: "Buzz message link; replaces channel and thread.",
    },
    author: {
      type: "string",
      description: "With channel: only this hex pubkey or npub.",
    },
    since: {
      type: "integer",
      description: "With channel: Unix seconds, at or after.",
    },
    before: { type: "integer", description: "Unix seconds, at or before." },
    before_id: {
      type: "string",
      description: "For paginating: with before, from a continue line.",
    },
    limit: {
      type: "integer",
      description: "Thread 100 (max 500), channel 30 (max 200).",
    },
  }),
  tool(
    "search",
    'Search messages you can read, best match first. The query q matches whole words only, not other forms of a word, and supports "exact phrase", -word and a or b. Without q, the newest messages matching the other fields. Each result has a link to cite it or open it with read.',
    {
      q: str,
      from: { type: "string", description: "me, a name, npub or hex pubkey." },
      people_only: {
        type: "boolean",
        description:
          "With q: only messages people wrote, leaving out agents and workflows.",
      },
      in: {
        type: "string",
        description:
          "A channel's name or ID, @name for your DM with someone, or a Buzz link.",
      },
      after: {
        type: "string",
        description:
          "Only messages at or after this time: a date YYYY-MM-DD (from its start, UTC), a UTC time YYYY-MM-DDTHH:MM:SSZ, or a time back from now: 7d, 2w, 3m, 1y.",
      },
      before: {
        type: "string",
        description:
          "Only messages before this time, not at it: a date YYYY-MM-DD (from its start, UTC, so that day is left out), a UTC time YYYY-MM-DDTHH:MM:SSZ, or a time back from now: 7d, 2w, 3m, 1y.",
      },
      sort: { type: "string", enum: ["relevance", "newest"] },
      limit: { type: "integer", description: "Default 30, max 100." },
      page: { type: "integer", description: "From a continue line." },
    },
    [],
    { readOnlyHint: true },
  ),
  tool(
    "channel_list",
    "Channels you are in; with all, every one you can see. System channels are listed only when types has system.",
    {
      q: str,
      all: { type: "boolean" },
      types: {
        type: "array",
        items: { type: "string", enum: CHANNEL_TYPES },
        minItems: 1,
        uniqueItems: true,
      },
    },
  ),
  tool("channel_get", "A channel's details (default: current).", {
    channel: str,
  }),
  tool(
    "workspace_list",
    "List your owner's sidebar workspaces on this local host: each one's ID and name.",
    {},
  ),
  tool(
    "workspace_conversations",
    "List the conversations you can read that your owner filed in a workspace. Local host only. A false complete flag means a scan or output limit was reached. Live relay changes can affect results during pagination.",
    {
      workspace: { ...str, description: "Exact ID from workspace_list." },
      include_archived: {
        type: "boolean",
        description: "Include archived conversations. Default false.",
      },
    },
    ["workspace"],
    { readOnlyHint: true },
  ),
  tool(
    "conversation_workspace",
    "Find where your owner filed a conversation you can read. Returns null when no filing is visible to you. Local host only.",
    { channel: { ...str, description: "Default: current conversation." } },
    [],
    { readOnlyHint: true },
  ),
  tool(
    "channel_create",
    "Create a channel. template: one of your owner's, by name. solo: a private Solo chat, with members added in the create.",
    {
      name: str,
      visibility: { type: "string", enum: ["open", "private"] },
      about: str,
      type: {
        type: "string",
        enum: ["stream", "forum", "system"],
        description:
          "system: left out of ordinary channel lists; anyone can still list an open one.",
      },
      ttl,
      join_role: joinRole,
      template: str,
      solo: { type: "boolean" },
      members: {
        ...strs,
        description: "Pubkeys or npubs who join in the create.",
      },
      workspace: {
        ...str,
        description:
          "Local host: exact ID from workspace_list. Your owner must see it: open, or with your owner in members. Without template, applies the workspace's defaults.",
      },
    },
    ["name", "visibility"],
  ),
  tool(
    "channel_move",
    "Move a conversation your owner can see, of any type, to one of their sidebar workspaces. Local host only.",
    {
      channel: { ...str, description: "Default: current." },
      workspace: {
        ...str,
        description: "Exact ID from workspace_list; empty unfiles it.",
      },
    },
    ["workspace"],
  ),
  tool(
    "workspace_create",
    "Create an empty sidebar workspace for your owner, as New workspace does. Local host only.",
    { name: str },
    ["name"],
  ),
  tool(
    "workspace_rename",
    "Rename one of your owner's sidebar workspaces. Local host only.",
    { workspace: workspaceId, name: str },
    ["workspace", "name"],
  ),
  tool(
    "workspace_remove",
    "Remove one of your owner's sidebar workspaces. Its conversations go back to their own sections; none is left or deleted. Local host only.",
    { workspace: workspaceId },
    ["workspace"],
    { readOnlyHint: false, destructiveHint: true },
  ),
  tool(
    "workspace_order",
    "Your owner's sidebar sections, top to bottom: each one's key and name. A workspace's key is group: and its ID; built-in sections have their own, such as dms. Local host only.",
    {
      order: {
        ...strs,
        description:
          "Keys to put first, in this order; the rest keep theirs. The answer is the new order.",
      },
    },
  ),
  tool("channel_update", "Change a channel's details.", {
    channel: str,
    name: str,
    about: str,
    visibility: { type: "string", enum: ["open", "private"] },
    ttl,
    join_role: joinRole,
    topic: str,
    purpose: str,
  }),
  tool("channel_join", "Join a channel.", { channel: str }),
  tool("channel_leave", "Leave a channel.", { channel: str }),
  tool("channel_archive", "Archive a channel.", { channel: str }),
  tool("channel_unarchive", "Unarchive a channel.", { channel: str }),
  tool("channel_delete", "Delete a channel permanently.", { channel: str }),
  tool("member_list", "A channel's members (default: current).", {
    channel: str,
    limit: { type: "integer", description: "Default 100, max 500." },
    offset: {
      type: "integer",
      description: "Members to skip, from a continue line.",
    },
  }),
  tool(
    "member_add",
    "Add pubkeys or npubs to a channel, optionally with a role.",
    { channel: str, pubkeys: strs, role: { type: "string", enum: ROLES } },
    ["pubkeys"],
  ),
  tool(
    "member_remove",
    "Remove pubkeys or npubs from a channel.",
    { channel: str, pubkeys: strs },
    ["pubkeys"],
  ),
  tool(
    "users",
    "Profiles by pubkey or name: each row's quoted name (the relay-verified display name when there is one, then the verified full name in parentheses when it differs), then @username, the handle to mention them by, when the relay verified one, then the quoted about text, then archived for an identity the relay archived. A name search leaves archived identities out unless include_archived is true; ids always returns them.",
    { ids: strs, q: str, include_archived: { type: "boolean" } },
  ),
  tool(
    "dm",
    "Open a DM with people, never agents; returns its channel. Your owner is added, so they see what you say there. A new DM with anyone the relay archived is refused.",
    { to: strs },
    ["to"],
  ),
  tool(
    "mem_get",
    "Read memory: slug gives its version and text; q finds entries with every word; neither lists slugs.",
    { slug: str, q: str },
  ),
  tool(
    "mem_set",
    "Write memory. To replace an entry, pass the version from your latest mem_get or mem_set of it as expected; without expected it only creates. A write replaces the whole entry: write the full new text once, never placeholder text over an existing slug.",
    { slug: str, text: str, path, expected: str },
    ["slug"],
  ),
  tool(
    "mem_rm",
    "Delete memory. Pass the version from your latest mem_get of it as expected. core cannot be deleted.",
    { slug: str, expected: str },
    ["slug", "expected"],
  ),
  tool(
    "notes_get",
    "Read a shared note, such as a team runbook, by name; without name, list notes. author: me (default for lists), all, an npub, a hex pubkey or a display name.",
    {
      name: str,
      author: str,
      latest: { type: "boolean" },
      tag: str,
      limit: { type: "integer" },
    },
  ),
  tool(
    "notes_set",
    "Publish your note under name, replacing your earlier one. title is needed the first time; title, summary and tags carry over when left out.",
    { name: str, title: str, summary: str, tags: strs, text: str, path },
    ["name"],
  ),
  tool("notes_rm", "Delete your note.", { name: str }, ["name"]),
  tool("canvas_get", "Read a channel's canvas and its version.", {
    channel: str,
  }),
  tool(
    "canvas_set",
    `Write a channel's canvas (at most ${LIVE_CANVAS_BYTES / 1024} KiB). To replace one, pass the version from your latest canvas_get or canvas_set of it as expected; without expected it only creates.`,
    {
      channel: str,
      content: str,
      path,
      expected: str,
    },
  ),
  tool(
    "canvas_history",
    "A channel's canvas revisions, newest first: each one's id, time, author, size and first line. The first page starts with the canvas's version.",
    {
      channel: str,
      before: { type: "integer", description: "Unix seconds, at or before." },
      before_id: {
        type: "string",
        description: "For paginating: with before, from a continue line.",
      },
    },
    [],
    { readOnlyHint: true },
  ),
  tool(
    "canvas_restore",
    "Republish an earlier canvas revision as the newest one; history is kept. Pass the version from the first page of your latest canvas_history as expected.",
    { id: str, channel: str, expected: str },
    ["id", "expected"],
    { readOnlyHint: false, destructiveHint: true },
  ),
  tool(
    "media_get",
    "Get a file of any type from a Buzz media URL: saves it locally and gives its path; an image is also shown.",
    { url: str },
    ["url"],
  ),
  tool(
    "repo",
    "A channel's Git repository (default: current): its URL and a header that lets git clone, fetch and push it as you for 60 seconds. create starts one for the channel.",
    {
      channel: str,
      create: { type: "string", description: "The new repository's name." },
      repo: { type: "string", description: "owner/name, when it has several." },
    },
  ),
  tool(
    "tabs",
    "Your owner's open tabs for this channel's threads, or open, close or rename a thread's tab. Opening never takes their focus; no name clears a rename.",
    {
      action: { type: "string", enum: ["open", "close", "rename"] },
      thread: str,
      name: str,
    },
  ),
];
