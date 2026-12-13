import type { BuzzEvent } from "../client";
import { CANVAS_HISTORY_PAGE } from "../../features/channel-templates/canvas-limits";
import {
  HEX,
  REPO,
  builtOn,
  optional,
  reason,
  required,
  tag,
  text,
  time,
  unixTime,
  unseen,
  waitUntil,
} from "./args";
import { type Handler, access, canvas, repos, start, target } from "./actions";
import { LIVE_CANVAS_BYTES } from "../../features/channel-templates/model";
import { checkCodeBlocks } from "../code-blocks";
import { sniff } from "./format";
import { threadReference } from "../../features/relay/thread-reference";

/** Each agent's repository creation in progress, so its turns start one at a
 * time: a second could otherwise pass the same checks and rebind the first. */
const creating = new Map<string, Promise<unknown>>();

/** The canvas, repository, media and tab tools' handlers. */
export const CONTENT_HANDLERS: Readonly<Record<string, Handler>> = {
  async canvas_get(tools, args) {
    const channel = text(args.channel) ?? tools.context.channel;
    if (!channel) throw new Error("channel is required here.");
    const head = await canvas(tools, channel);
    return head ? `version: ${head.id}\n\n${head.content}` : "No canvas.";
  },

  async canvas_set(tools, args) {
    const { client, context } = tools;
    const channel = text(args.channel) ?? context.channel;
    if (!channel) throw new Error("channel is required here.");
    const content = (await tools.body(args, true, "content")) as string;
    await checkCodeBlocks(content);
    const expected = text(args.expected);
    // A copied canvas_get reply would save its header into the canvas.
    if (/^version: [0-9a-f]{64}\n/.test(content))
      throw new Error(
        "Leave out the version line from canvas_get; pass the version as expected.",
      );
    if (new TextEncoder().encode(content).length > LIVE_CANVAS_BYTES)
      throw new Error(
        `The canvas is over its limit of ${LIVE_CANVAS_BYTES} bytes.`,
      );
    const head = await canvas(tools, channel);
    // Others may have saved since this session read the canvas: replacing
    // needs the version it was shown, so nothing it never saw is lost.
    const changed = () =>
      new Error(
        head
          ? `The canvas changed since version ${head.id}. Read it again with canvas_get, merge your change into it, and pass the new version as expected.`
          : "Another canvas was just saved. Read it with canvas_get, merge your change into it, and pass its version as expected.",
      );
    if (!head && expected)
      throw new Error(
        `No canvas in ${channel} to replace; leave out expected to create it.`,
      );
    if (head && !expected)
      throw new Error(
        "The channel has a canvas. Read it with canvas_get, keep what still holds, and pass its version as expected.",
      );
    if (head && expected !== head.id)
      throw new Error(
        `The canvas changed since version ${expected}. Read it again with canvas_get, merge your change into it, and pass the new version as expected.`,
      );
    // The newest canvas wins, so a write must be dated after the current one.
    const after = head ? (head.created_at + 1) * 1000 : 0;
    if (after - Date.now() > 5000)
      throw new Error("The canvas was just changed; try again.");
    await waitUntil(after);
    // The relay refuses it if the canvas moved past the head read above.
    const saved = await client
      .publish({
        kind: 40100,
        content,
        tags: [
          ["h", channel],
          ["expected-revision", head?.id ?? "none"],
        ],
      })
      .catch((error: unknown) => {
        throw reason(error).includes("conflict:") ? changed() : error;
      });
    const selected = await canvas(tools, channel).catch((error: unknown) => {
      throw new Error(
        `saved as version ${saved.id}, but the canvas could not be read back to confirm it is current: ${reason(error)}. Read canvas_get before you write again.`,
      );
    });
    if (selected?.id === saved.id) return `saved; version ${saved.id}`;
    if (selected && builtOn(selected, saved.id))
      return `saved as version ${saved.id}; it has since been edited as version ${selected.id}. Read canvas_get before you write again.`;
    throw new Error(
      `conflict: the canvas was saved as version ${saved.id}, but another (${selected?.id ?? "none"}) is now current. Read canvas_get, merge your change into it, and pass its version as expected.`,
    );
  },

  async canvas_history(tools, args) {
    const channel = text(args.channel) ?? tools.context.channel;
    if (!channel) throw new Error("channel is required here.");
    const before = unixTime(args, "before");
    const beforeId = args.before_id;
    if (beforeId !== undefined && before === undefined)
      throw new Error("before_id needs before, from the same continue line.");
    if (
      beforeId !== undefined &&
      (typeof beforeId !== "string" || !HEX.test(beforeId))
    )
      throw new Error("before_id must be a 64-character event ID.");
    // A page as the app's history shows it, with the relay's cursor. The
    // first is read from the writer, so it includes a write just confirmed.
    const rows = await tools.client.query([
      {
        kinds: [40100],
        "#h": [channel],
        limit: CANVAS_HISTORY_PAGE,
        ...(before === undefined
          ? { consistency: "strong" as const }
          : { until: before }),
        ...(beforeId ? { before_id: beforeId } : {}),
      },
    ]);
    if (!rows.length) {
      if (before === undefined && !(await tools.metadata(channel)))
        throw unseen(channel);
      return before === undefined ? "No canvas." : "No older revisions.";
    }
    const lines = rows.map((row) => {
      const first = row.content.trim().split("\n", 1)[0] ?? "";
      const bytes = new TextEncoder().encode(row.content).length;
      return `${row.id} ${time(row.created_at)} ${row.pubkey} ${bytes}B ${first.slice(0, 80)}`;
    });
    const last = rows.at(-1);
    if (last && rows.length >= CANVAS_HISTORY_PAGE)
      lines.push(
        `Older revisions may remain; continue with ${JSON.stringify({ channel, before: last.created_at, before_id: last.id })}`,
      );
    if (before === undefined) lines.unshift(`version: ${rows[0]?.id}`, "");
    return lines.join("\n");
  },

  async canvas_restore(tools, args) {
    const { client, context } = tools;
    const id = required(args, "id");
    if (!HEX.test(id)) throw new Error("id must be a 64-character event ID.");
    const expected = required(args, "expected");
    const channel = text(args.channel) ?? context.channel;
    if (!channel) throw new Error("channel is required here.");
    // Read from the writer, as the app does, so the guard sees the real head.
    const head = async () =>
      (
        await client.query([
          { kinds: [40100], "#h": [channel], limit: 1, consistency: "strong" },
        ])
      )[0];
    const [revision] = await client.query([{ ids: [id], limit: 1 }]);
    if (
      revision?.kind !== 40100 ||
      !revision.tags.some((t) => t[0] === "h" && t[1] === channel)
    )
      throw new Error(
        `No canvas revision ${id} in ${channel}; canvas_history lists them.`,
      );
    if (new TextEncoder().encode(revision.content).length > LIVE_CANVAS_BYTES)
      throw new Error(
        `Revision ${id} is over the canvas limit of ${LIVE_CANVAS_BYTES} bytes, so it cannot be restored.`,
      );
    const current = await head();
    // Guard the version the agent saw, never one that replaced it since.
    if (current?.id !== expected)
      throw new Error(
        `The canvas changed since version ${expected}. Read canvas_history again before you restore.`,
      );
    if (current.id === id) return "That revision is already the canvas.";
    // The newest canvas wins, so a write must be dated after the current one.
    const after = (current.created_at + 1) * 1000;
    if (after - Date.now() > 5000)
      throw new Error("The canvas was just changed; try again.");
    await waitUntil(after);
    // The relay refuses it if the canvas moved past the revision read above.
    const saved = await client.publish({
      kind: 40100,
      content: revision.content,
      tags: [
        ["h", channel],
        ["expected-revision", expected],
      ],
    });
    const selected = await head().catch((error: unknown) => {
      throw new Error(
        `restored ${id} as ${saved.id}, but the canvas could not be read back to confirm it is current: ${reason(error)}. Read canvas_history before you retry.`,
      );
    });
    if (selected?.id === saved.id) return `restored ${id} as ${saved.id}`;
    if (selected && builtOn(selected, saved.id))
      return `restored ${id} as ${saved.id}; it has since been edited as version ${selected.id}. Read canvas_history before you write again.`;
    throw new Error(
      `conflict: the restore was received, but another canvas (${selected?.id}) is now current. Read canvas_history again before you retry.`,
    );
  },

  async repo(tools, args) {
    const { client } = tools;
    const { gitAuth } = client;
    if (!gitAuth) throw new Error("Git access needs Buzz Desktop.");
    const channel = target(tools, args);
    const create = optional(args, "create");
    if (create !== undefined) {
      if (!REPO.test(create) || create.includes(".."))
        throw new Error(
          "create must be 1 to 64 letters, digits, '.', '_' or '-', not starting with '.'.",
        );
      const previous = creating.get(client.pubkey) ?? Promise.resolve();
      const started = previous
        .catch(() => {})
        .then(async () => {
          const created = await start(tools, channel, create);
          try {
            return await access(gitAuth, created);
          } catch (error) {
            throw new Error(
              `Started ${create}, but its Git header failed: ${reason(error)} Call repo again without create.`,
            );
          }
        });
      creating.set(client.pubkey, started);
      try {
        return await started;
      } finally {
        if (creating.get(client.pubkey) === started)
          creating.delete(client.pubkey);
      }
    }
    const { found, complete } = await repos(tools, channel, false);
    const name = optional(args, "repo");
    const chosen = found.filter(
      (event) => !name || `${event.pubkey}/${tag(event, "d")}` === name,
    );
    if (chosen.length === 1 && (complete || name))
      return access(gitAuth, chosen[0] as BuzzEvent);
    const listed = found.map((event) => `${event.pubkey}/${tag(event, "d")}`);
    if (!complete)
      throw new Error(
        `This channel's repositories could not all be read; try again${listed.length ? `, or choose repo: ${listed.join(", ")}` : ""}.`,
      );
    if (!found.length)
      throw new Error(
        "This channel has no repository from its owners or admins.",
      );
    throw new Error(`Choose repo: ${listed.join(", ")}`);
  },

  async media_get(tools, args) {
    const media = await tools.client.media(required(args, "url"));
    const saved = `Saved ${media.path} (${media.type}, ${media.size} bytes).`;
    if (media.data) {
      // The first 12 bytes name the type.
      const head = atob(media.data.slice(0, 16));
      const type = sniff(Uint8Array.from(head, (c) => c.charCodeAt(0)));
      if (type?.startsWith("image/"))
        return { data: media.data, type, text: saved };
    }
    return `${saved} Open it with your own tools.`;
  },

  async tabs(tools, args) {
    const { client, context } = tools;
    const tabs = client.tabs;
    if (!tabs)
      throw new Error(
        "Tabs are kept in Buzz Desktop and are unavailable here.",
      );
    // Only the channel the agent works in, so it never pulls the owner
    // toward another conversation.
    const channel = context.channel;
    if (!channel) throw new Error("Tabs need a channel to work in.");
    if (args.action === undefined) {
      const open = tabs.list(channel);
      return open.length
        ? open
            .map(
              (tab) =>
                `${tab.root} ${tab.pane}${tab.name ? ` ${JSON.stringify(tab.name)}` : ""}${tab.shown ? " (shown)" : ""}`,
            )
            .join("\n")
        : "No thread tabs open.";
    }
    if (
      args.action !== "open" &&
      args.action !== "close" &&
      args.action !== "rename"
    )
      throw new Error("action must be open, close or rename.");
    const event = await tools.event(required(args, "thread"));
    if (tag(event, "h") !== channel)
      throw new Error(`${event.id} is not in this channel.`);
    // Resolve the root as the reader does, so the tab matched is the one shown.
    const root = threadReference(event)?.rootId ?? event.id;
    if (args.action === "open")
      return tabs.open(channel, root) ? `opened ${root}` : "already open";
    if (args.action === "rename")
      return tabs.rename(channel, root, optional(args, "name") ?? "")
        ? "renamed"
        : "not open";
    const closed = tabs.close(channel, root);
    if (closed === "shown")
      throw new Error("Your owner is looking at that tab, so it stays open.");
    return closed === "closed" ? "closed" : "not open";
  },
};
