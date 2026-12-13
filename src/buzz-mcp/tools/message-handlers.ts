import {
  type Args,
  HEX,
  MESSAGES,
  SEARCH,
  THREAD,
  audienceOf,
  bound,
  ignoreBlankFields,
  pubkey,
  requestOf,
  required,
  searchTime,
  tag,
  text,
  time,
  unixTime,
  utc,
  waitUntil,
} from "./args";
import type { BuzzEvent } from "../client";
import { CUSTOM_REACTION } from "../../features/relay/emoji";
import { type Handler, post } from "./actions";
import { checkCodeBlocks } from "../code-blocks";
import { edited, rootOf, snippet } from "./format";
import { messageAuthor } from "../../features/relay/fold";
import { parseBuzzLink } from "../../features/navigation/buzz-links";
import { readSubthread } from "../../features/relay/subthread";
import { threadReference } from "../../features/relay/thread-reference";

/** The message tools' handlers: sending, replying, editing, deleting, reacting, pinning, reading and search. */
export const MESSAGE_HANDLERS: Readonly<Record<string, Handler>> = {
  async send(tools, args) {
    const { context } = tools;
    args = ignoreBlankFields(args, ["channel", "reply"]);
    const reply =
      text(args.reply) ??
      (args.channel === undefined ? context.root : undefined);
    // A reply goes to its message's channel.
    const channel =
      text(args.channel) ??
      (reply && reply !== context.root
        ? tag(await tools.event(reply), "h")
        : undefined) ??
      context.channel;
    if (!channel) throw new Error("channel is required here.");
    if (reply && context.topLevel && channel === context.channel)
      throw new Error(
        "This chat stays at the top level: send again without reply.",
      );
    const audienceTags = [...audienceOf(args), ...requestOf(args)];
    const thread = reply ? await tools.threadTags(reply, channel) : [];
    // The thread a reply joins: its reply link, which names the task
    // subthread rather than the physical root.
    const joined = thread.find(([, , , marker]) => marker === "reply")?.[1];
    return post(tools, channel, args, thread, audienceTags, joined);
  },

  async reply_in_subthread(tools, args) {
    const { context } = tools;
    const parent = text(args.parent)?.toLowerCase();
    if (!parent) throw new Error("parent is required.");
    const target =
      parent === context.root ? undefined : await tools.event(parent);
    const channel = (target && tag(target, "h")) ?? context.channel;
    if (!channel) throw new Error("No channel for that message.");
    if (context.topLevel && channel === context.channel)
      throw new Error("This chat stays at the top level: use send instead.");
    const audienceTags = [...audienceOf(args), ...requestOf(args)];
    // As relay ingest reads it: the last valid marker, in either case.
    const root = target
      ? (threadReference(target)?.rootId ?? target.id)
      : (context.sourceRoot ?? parent);
    return post(
      tools,
      channel,
      args,
      root === parent
        ? [["e", root, "", "reply"]]
        : [
            ["e", root, "", "root"],
            ["e", parent, "", "reply"],
          ],
      audienceTags,
      // Under the task message, or any message below it, the reply is in
      // the task's own subthread. Unsure is no.
      parent === context.root ||
        (target && (await tools.inTaskSubthread(target, channel)))
        ? context.root
        : root,
    );
  },

  async edit(tools, args) {
    const id = required(args, "id");
    const target = await tools.event(id);
    const channel = tag(target, "h");
    if (!channel) throw new Error(`${id} is not a channel message.`);
    const content = required(args, "text");
    await checkCodeBlocks(content);
    if (!tools.client.effectiveEdit)
      throw new Error("This host cannot obtain effective edit state.");
    const effective = await tools.client.effectiveEdit(id, channel);
    const after = (effective.created_at + 1) * 1000;
    if (after - Date.now() > 5000)
      throw new Error(
        "The message was just changed; try again when the clock catches up.",
      );
    await waitUntil(after);
    await tools.client.publish({
      kind: 40003,
      content,
      // An edit replaces attachments too, including an explicitly empty set.
      tags: [
        ["h", channel],
        ["e", id],
        ...effective.tags.filter((t) => t[0] === "imeta"),
        ...(await tools.emoji(content)),
      ],
    });
    return "edited";
  },

  async delete(tools, args) {
    const { client } = tools;
    const id = required(args, "id");
    const target = await tools.event(id);
    const channel = tag(target, "h");
    if (!channel) throw new Error(`${id} is not a channel message.`);
    if (target.pubkey !== client.pubkey)
      throw new Error("Only your own messages can be deleted.");
    await client.publish({
      kind: 5,
      content: "",
      tags: [
        ["h", channel],
        ["e", id],
        ["k", String(target.kind)],
      ],
    });
    return "deleted";
  },

  async react(tools, args) {
    const { client } = tools;
    const id = required(args, "id");
    const emoji = required(args, "emoji");
    if (args.off !== true) {
      const target = await tools.event(id);
      // A `:shortcode:` reaction renders only with its NIP-30 tag, so one
      // outside the community palette is refused rather than published bare.
      const isCustom = CUSTOM_REACTION.test(emoji);
      const custom = isCustom ? await tools.emoji(emoji) : [];
      if (isCustom && !custom.length)
        throw new Error(`unknown custom emoji ${emoji}`);
      await client.publish({
        kind: 7,
        content: emoji,
        tags: [
          ["e", id],
          [
            "p",
            messageAuthor(
              { ...target, tags: target.tags.map((tag) => [...tag]) },
              client.signingAuthority ?? undefined,
            ),
          ],
          ...custom,
        ],
      });
      return "reacted";
    }
    const mine = await client.query([
      { kinds: [7], "#e": [id], authors: [client.pubkey], limit: 100 },
    ]);
    const reaction = mine.find((event) => event.content === emoji);
    if (!reaction) return "no such reaction";
    await client.publish({ kind: 5, content: "", tags: [["e", reaction.id]] });
    return "removed";
  },

  async pin(tools, args) {
    const id = required(args, "id");
    const channel = tag(await tools.event(id), "h");
    if (!channel) throw new Error(`${id} is not a channel message.`);
    await tools.client.publish({
      kind: args.off === true ? 40011 : 40010,
      content: "",
      tags: [
        ["h", channel],
        ["e", id],
        // NIP-PM: each new command is a distinct event.
        ["client-id", crypto.randomUUID()],
      ],
    });
    return args.off === true ? "unpinned" : "pinned";
  },

  async read(tools, args) {
    const { client, context } = tools;
    // A session that kept an older tool list may still search through read.
    if (text(args.q))
      throw new Error("read does not search; use search with the same q.");
    args = ignoreBlankFields(args, [
      "channel",
      "thread",
      "message_url",
      "author",
      "before_id",
    ]);
    if (args.message_url !== undefined) {
      if (args.channel !== undefined || args.thread !== undefined)
        throw new Error(
          "message_url cannot be combined with channel or thread.",
        );
      const link =
        typeof args.message_url === "string"
          ? parseBuzzLink(args.message_url)
          : null;
      if (link?.format !== "legacy" || !link.messageId)
        throw new Error("message_url must be a Buzz message link.");
      args = { ...args, channel: link.channelId, thread: link.messageId };
    }
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const before = unixTime(args, "before");
    const since = unixTime(args, "since");
    if (since !== undefined && before !== undefined && since > before)
      throw new Error("since must not be after before.");
    let author: string | undefined;
    if (args.author !== undefined)
      try {
        author = pubkey(args.author as string);
      } catch {
        throw new Error(
          "author must be a hex pubkey or npub; users finds one by name.",
        );
      }
    const beforeId = args.before_id;
    if (beforeId !== undefined && before === undefined)
      throw new Error("before_id needs before, from the same continue line.");
    if (
      beforeId !== undefined &&
      (typeof beforeId !== "string" || !HEX.test(beforeId))
    )
      throw new Error("before_id must be a 64-character event ID.");
    const filters = {
      ...(author ? { authors: [author] } : {}),
      ...(since !== undefined ? { since } : {}),
    };
    // The relay's cursor: at or before `until`, after `before_id` at a tie.
    const cursor = {
      ...(before !== undefined ? { until: before } : {}),
      ...(beforeId ? { before_id: beforeId } : {}),
    };
    let channel = text(args.channel) ?? context.channel;
    let scope: { channel?: string; root?: string };
    let max: number;
    let more: Args;
    let found: readonly BuzzEvent[];
    let first: BuzzEvent | undefined;
    if (text(args.thread) || (args.channel === undefined && context.root)) {
      if (author || since !== undefined)
        throw new Error(
          "author and since filter a channel read, not a thread; add channel, or use search.",
        );
      const id = text(args.thread) ?? (context.root as string);
      let root = id;
      if (id !== context.root) {
        const event = await tools.event(id);
        root = rootOf(event);
        channel = tag(event, "h") ?? channel;
      }
      if (!channel) throw new Error("channel is required here.");
      const sourceRoot = root === context.root ? context.sourceRoot : undefined;
      if (sourceRoot && channel !== context.channel)
        throw new Error("The task thread is in a different channel.");
      max = bound(limit, 100, 500);
      // The root comes on the first page only, apart from the replies' limit
      // and cursor.
      const events = await client.query([
        {
          kinds: THREAD,
          "#h": [channel],
          "#e": [sourceRoot ?? root],
          // The task anchor may also be returned by the physical reply query.
          limit: max + (sourceRoot ? 2 : 1),
          ...cursor,
        },
        ...(before === undefined || sourceRoot
          ? [
              {
                ids: [root],
                kinds: [...THREAD, 45001],
                ...(sourceRoot ? { "#h": [channel] } : {}),
                limit: 1,
              },
            ]
          : []),
      ]);
      first = events.find((event) => event.id === root);
      found = events.filter((event) => event.id !== root);
      scope = { channel, root };
      more = { thread: root, limit: max };
    } else {
      if (!channel) throw new Error("channel is required here.");
      max = bound(limit, 30, 200);
      found = await client.query([
        {
          kinds: MESSAGES,
          "#h": [channel],
          limit: max + 1,
          ...cursor,
          ...filters,
        },
      ]);
      scope = { channel };
      more = {
        channel,
        ...(author ? { author } : {}),
        ...(since !== undefined ? { since } : {}),
        limit: max,
      };
    }
    // One more than the limit tells whether older messages remain; the last
    // shown, in the relay's newest-first order, is where the next page starts.
    // A short page is only what the relay returned: serving-time filtering and
    // retention can leave older history unseen.
    const shown = found.slice(0, max);
    const last = shown.at(-1);
    const page = first ? [first, ...shown] : shown;
    const branch =
      scope.root && scope.root === context.root && context.sourceRoot
        ? await readSubthread(
            page,
            { channel, root: context.sourceRoot, anchor: scope.root },
            THREAD,
            (filters) => client.query(filters),
          )
        : undefined;
    const lines = await tools.messages(branch?.events ?? page, scope);
    if (!lines.length && !(scope.root === context.root && context.sourceRoot))
      return "No messages.";
    const noun = scope.root ? "replies" : "messages";
    return [
      scope.root ? `thread ${scope.root} in ${channel}` : `channel ${channel}`,
      ...lines,
      ...(branch?.incomplete
        ? ["Some replies could not be verified as part of this task."]
        : []),
      last && found.length > max
        ? `Older ${noun} remain; continue with ${JSON.stringify({ ...more, before: last.created_at, before_id: last.id })}`
        : `The relay returned no older ${noun}.`,
    ].join("\n");
  },

  async search(tools, args) {
    const { client } = tools;
    args = ignoreBlankFields(args, ["q", "from", "in", "after", "before"]);
    const q = text(args.q);
    // 0 is what a model sends for a field it means to leave out.
    const limit = bound(
      typeof args.limit === "number" ? args.limit || undefined : undefined,
      30,
      100,
    );
    const page = (args.page as number) || 1;
    if (!Number.isSafeInteger(page) || page < 1)
      throw new Error("page must be a whole number, 1 or more.");
    const sort = text(args.sort) ?? "relevance";
    if (sort !== "relevance" && sort !== "newest")
      throw new Error("sort must be relevance or newest.");
    if (args.people_only !== undefined && typeof args.people_only !== "boolean")
      throw new Error("people_only must be true or false.");
    const peopleOnly = args.people_only === true;
    if (peopleOnly && !q) throw new Error("people_only requires q.");
    if (peopleOnly) {
      const supported =
        client.searchFrom !== undefined
          ? client.searchFrom
          : client.searchFromLookup
            ? await client.searchFromLookup(client.signal)
            : false;
      if (!supported)
        throw new Error("This community does not support people_only search.");
    }
    const since = searchTime(args, "after");
    const before = searchTime(args, "before");
    // `before` excludes its time; the relay's `until` includes it.
    const until = before === undefined ? undefined : before - 1;
    if (since !== undefined && until !== undefined && since > until)
      throw new Error("after must be earlier than before.");
    const from =
      args.from === undefined
        ? undefined
        : await tools.author(String(args.from).trim().replace(/^@/, ""));
    const place =
      args.in === undefined ? undefined : await tools.place(String(args.in));
    if (!q && !from && !place && since === undefined && until === undefined)
      throw new Error("Give q, or from, in, after or before.");
    const newest = !q || sort === "newest";
    const found = await client.query([
      {
        kinds: q ? SEARCH : MESSAGES,
        limit,
        ...(q ? { search: q } : {}),
        // Bridge extensions: a newest-first search, people-only filter, and a later page.
        ...(q && newest ? { search_sort: "newest" } : {}),
        ...(q && peopleOnly ? { search_from: "people" } : {}),
        ...(page > 1 ? { page } : {}),
        ...(from ? { authors: [from] } : {}),
        ...(place ? { "#h": [place.id] } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
      },
    ]);
    // Keep the relay's order: for a search, best match first.
    const edits = found.length
      ? await client.query([
          { kinds: [40003], "#e": found.map((e) => e.id), limit: 500 },
        ])
      : [];
    const latest = new Map(edited([...found, ...edits]).map((e) => [e.id, e]));
    const hits = found.flatMap((event) => latest.get(event.id) ?? []);
    // Newest first if this community supports it (it advertises
    // `buzz-search-sort`). An older relay ignores `search_sort` and ranks by
    // relevance; that shows here only when the page is out of date order, so
    // one hit, or a relevance page that happens to be in date order, is still
    // called newest first.
    const unsorted =
      q &&
      newest &&
      hits.some(
        (event, i) =>
          i > 0 && event.created_at > (hits[i - 1] as BuzzEvent).created_at,
      );
    const order = !newest
      ? "best match first"
      : unsorted
        ? "best match first (this community can't sort a search by newest)"
        : "newest first";
    const owners = hits.flatMap((event) => tag(event, "auth") ?? []);
    const { names, usernames } = await tools.people([
      ...(from ? [from] : []),
      ...hits.map((e) => e.pubkey),
      ...owners,
    ]);
    // Always the key: anyone can take another person's display name.
    const who = (key: string) => {
      const name = names.get(key);
      const username = usernames.get(key);
      return [key, name && JSON.stringify(name), username && `@${username}`]
        .filter(Boolean)
        .join(" ");
    };
    const asked = [
      q && JSON.stringify(q),
      peopleOnly && "from people",
      from && `from ${who(from)}`,
      place && `in ${place.label}`,
      text(args.after) && `after ${text(args.after)}`,
      text(args.before) && `before ${text(args.before)}`,
    ]
      .filter(Boolean)
      .join(" ");
    const scope =
      "Searched with your own access: channels you're in and open channels, not other people's private channels or DMs.";
    if (!hits.length)
      return `No messages${page > 1 ? ` on page ${page}` : ""} for ${asked}.\n${scope}`;
    const places = await tools.places(hits.flatMap((e) => tag(e, "h") ?? []));
    const words = q?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const lines = hits.map((event, i) => {
      const channel = tag(event, "h");
      const thread = threadReference(event)?.rootId;
      const owner = tag(event, "auth");
      const link = channel
        ? `buzz://message?${new URLSearchParams({ channel, id: event.id, ...(thread ? { thread } : {}) })}`
        : event.id;
      const meta = [
        link,
        channel && (places.get(channel) ?? channel),
        `from ${who(event.pubkey)}`,
        owner && `claimed owner ${who(owner)}`,
        time(event.created_at),
        thread && "in a thread",
      ].filter(Boolean);
      const body = snippet(
        event.content.replace(/\s+/g, " ").trim(),
        words,
        400,
      );
      return `[${(page - 1) * limit + i + 1}] ${meta.join(" · ")}\n    ${body}`;
    });
    const more = {
      ...(q ? { q } : {}),
      ...(peopleOnly ? { people_only: true } : {}),
      ...(from ? { from } : {}),
      ...(place ? { in: place.id } : {}),
      // Resolved, so a span like 7d does not move between pages.
      ...(since !== undefined ? { after: utc(since) } : {}),
      ...(before !== undefined ? { before: utc(before) } : {}),
      ...(q && newest ? { sort } : {}),
      limit,
      page: page + 1,
    };
    return [
      `${hits.length} result${hits.length === 1 ? "" : "s"} for ${asked}, ${order}.`,
      scope,
      ...lines,
      found.length >= limit
        ? `More may match; continue with ${JSON.stringify(more)}`
        : "No more matches.",
    ].join("\n");
  },
};
