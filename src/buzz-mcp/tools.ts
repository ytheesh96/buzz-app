// The Buzz tools: what an agent does in Buzz, in the wire formats the `buzz`
// CLI writes. Names, arguments and descriptions are kept short because every
// session pays for them in context. Each tool answers in plain text.

import { AGENT_HANDLERS } from "./tools/agent-handlers";
import { type Args, list, text } from "./tools/args";
import type { BuzzClient, Context } from "./client";
import { CHANNEL_HANDLERS } from "./tools/channel-handlers";
import { CONTENT_HANDLERS } from "./tools/content-handlers";
import type { Handler } from "./tools/actions";
import { MEMORY_HANDLERS } from "./tools/memory-handlers";
import { MESSAGE_HANDLERS } from "./tools/message-handlers";
import { TOOLS } from "./tools/list";
import { Tools } from "./tools/channels";

/** Capture built-in outgoing text before review. Dispatch receives these same
 * arguments, so an approved path cannot supply different bytes afterward. */
export async function captureToolBody(
  client: BuzzClient,
  name: string,
  args: Record<string, unknown>,
) {
  if (
    (name === "agent_create" || name === "agent_update") &&
    text(args.picture)
  )
    throw new Error("Protected picture uploads are not supported.");
  const message = name === "send" || name === "reply_in_subthread";
  if (
    !message &&
    name !== "mem_set" &&
    name !== "notes_set" &&
    name !== "canvas_set"
  )
    return;
  if (message && list(args.files).length)
    throw new Error(
      "Protected attachment uploads are not supported; send reviewable text instead.",
    );
  const path = text(args.path);
  if (!path) return;
  args[name === "canvas_set" ? "content" : "text"] = new TextDecoder().decode(
    await client.read(path),
  );
  delete args.path;
}

/** Runs tool `name` for an agent working in `context`. A throw is a tool
 * error for the agent to correct. */
export function callTool(
  client: BuzzClient,
  context: Context,
  name: string,
  args: Args,
) {
  const handler = HANDLERS[name];
  if (!handler) throw new Error(`No tool ${name}`);
  // A channel or member tool refuses arguments it does not list, so a
  // misspelled target cannot fall back to the current channel.
  if (
    name.startsWith("channel_") ||
    name.startsWith("member_") ||
    name === "agent_update"
  ) {
    const listed =
      TOOLS.find((tool) => tool.name === name)?.inputSchema.properties ?? {};
    const extra = Object.keys(args).filter(
      (key) => !Object.hasOwn(listed, key),
    );
    if (extra.length)
      return Promise.reject(
        new Error(`${extra.join(", ")} cannot be used with ${name}.`),
      );
  }
  return handler(new Tools(client, context), args);
}

const HANDLERS: Readonly<Record<string, Handler>> = {
  ...AGENT_HANDLERS,
  ...MESSAGE_HANDLERS,
  ...CHANNEL_HANDLERS,
  ...MEMORY_HANDLERS,
  ...CONTENT_HANDLERS,
};

export { type Reply, SHOWN_WORDS } from "./tools/args";
export { memoryVersion } from "./tools/format";
export { TOOLS, type Tool } from "./tools/list";
export { quoted } from "./tools/names";
