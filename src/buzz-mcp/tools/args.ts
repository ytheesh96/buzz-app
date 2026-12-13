import type { BuzzClient, BuzzEvent } from "../client";
import { decode } from "nostr-tools/nip19";
import { detailsBrief } from "../../features/relay/audience";
import { detailsDraftErrors } from "../../features/relay/channel-details-protocol";
import { optionTags } from "../../features/relay/message-choices";

// Argument parsing, shared constants and small helpers for the Buzz tools.

/** Message kinds as the CLI reads them. */
export const MESSAGES = [9, 40002, 40008, 45001, 45003];
export const THREAD = [9, 40002, 40008, 45003];
export const SEARCH = [9, 40002, 45001, 45003];
export const HEX = /^[0-9a-f]{64}$/;
/** A NIP-23 long-form note, as `buzz notes` writes it. */
export const NOTE = 30023;
/** A channel ID, as Buzz links accept it. */
export const CHANNEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
/** A repository name the community accepts. */
export const REPO = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,63}$/;
/** Pages of a channel's repository announcements read before giving up. */
export const REPO_PAGES = 5;
export const CHANNEL_BYTES = 16_384;
export const CHANNEL_PARTIAL =
  "Partial channel list: scan or output limit reached. Narrow with q or use a known channel ID.";
export type Args = Readonly<Record<string, unknown>>;
/** A tool's answer: text, or an image (base64 `data`) for the agent to see,
 * with any `text` about it. */
export type Reply =
  | string
  | Readonly<{ data: string; type: string; text?: string }>;

/** The signed request a post belongs to: the turn's triggering message,
 * which a thread reply's flattened reply link cannot name. */
export function requestOf(args: Args): string[][] {
  if (args.request === undefined) return [];
  const id = text(args.request)?.toLowerCase();
  if (!id || !HEX.test(id)) throw new Error(`Not an event id: ${args.request}`);
  return [["buzz:request", id]];
}

/** The tags for a message's tap-to-choose options. */
export function optionsOf(args: Args): string[][] {
  if (args.options === undefined) return [];
  if (!Array.isArray(args.options))
    throw new Error("options must be a list of {id, label}.");
  return optionTags(
    args.options.map((option) => {
      const { id, label, style } = (option ?? {}) as Record<string, unknown>;
      return {
        id: typeof id === "string" ? id : "",
        label: typeof label === "string" ? label : "",
        ...(typeof style === "string" ? { style } : {}),
      };
    }),
  );
}

/** The tags for a message's required audience. */
export function audienceOf(args: Args): string[][] {
  const { audience } = args;
  if (
    audience !== "everyone" &&
    audience !== "details" &&
    audience !== "agents"
  )
    throw new Error("audience must be everyone, details or agents.");
  return audience === "everyone" ? [] : [["audience", audience]];
}

/** Waits until `at`. A timer can fire a moment early, which would date the
 * write in the second it must follow. */
export async function waitUntil(at: number) {
  while (Date.now() < at)
    await new Promise((resolve) => setTimeout(resolve, at - Date.now()));
}

export function pubkey(value: string) {
  if (HEX.test(value.toLowerCase())) return value.toLowerCase();
  try {
    const decoded = decode(value);
    if (decoded.type === "npub") return decoded.data;
  } catch {}
  throw new Error(`Not a pubkey: ${value}`);
}
export function parse(content: string): Record<string, unknown> {
  try {
    const value = JSON.parse(content);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}
export const tag = (event: BuzzEvent, name: string) =>
  event.tags.find((t) => t[0] === name)?.[1];
export const has = (event: BuzzEvent, name: string) =>
  event.tags.some((t) => t[0] === name);
export type Member = Readonly<{ pubkey: string; role: string }>;
// A canvas written against version `id` kept that version's change.
export const builtOn = (canvas: BuzzEvent, id: string) =>
  canvas.tags.some((t) => t[0] === "expected-revision" && t[1] === id);

export const reason = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Loads until `done` holds, a few times, and returns the last load: the
 * relay updates a channel's state just after answering. */
export async function until<T>(
  load: () => Promise<T>,
  done: (value: T) => boolean,
) {
  let value = await load();
  for (let tries = 1; !done(value) && tries < 5; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    value = await load();
  }
  return value;
}

/** A channel without visible metadata, including a newly created channel. */
export const unseen = (channel: string) =>
  new Error(
    `No channel ${channel} that you can see (it may not be visible yet). If you supplied a name, channel_list with q finds its ID.`,
  );

/** A failed read after a write, as the reason the write is not confirmed. */
export const unread = (error: unknown) =>
  new Error(`its state could not be read back: ${reason(error)}`);

/** A list of pubkeys or npubs, each once; any other entry is refused, not dropped. */
export function keys(args: Args, name: string) {
  const value = args[name];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new Error(`${name} must be a list of pubkeys.`);
  return [...new Set(value.map(pubkey))];
}

/** An optional text argument, trimmed; refused when it is not text. */
export function optional(args: Args, key: string) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be text.`);
  return value.trim();
}

/** A `ttl` argument: undefined when absent or 0, which means never. */
export function seconds(value: unknown) {
  if (value === undefined || value === 0) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw new Error("ttl must be a whole number of seconds.");
  return value;
}

/** A `join_role` argument: undefined when absent. */
export function joinRoleArg(args: Args) {
  const value = args.join_role;
  if (value === undefined) return undefined;
  if (value !== "member" && value !== "guest")
    throw new Error("join_role must be member or guest.");
  return value;
}

/** A `since` or `before` argument: a Unix time in seconds, inclusive. */
export function unixTime(args: Args, key: string) {
  const value = args[key];
  // 0 is left out too: no message is from before 1970.
  if (value === undefined || value === 0) return undefined;
  // In milliseconds, a time from this century is past the year 5000.
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) >= 1e11
  )
    throw new Error(
      `${key} must be Unix seconds: a whole number, not milliseconds.`,
    );
  return value as number;
}

const AGO: Record<string, number> = { d: 1, w: 7, m: 30, y: 365 };

/** Unix `seconds` as a UTC time searchTime reads back. */
export const utc = (seconds: number) =>
  new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/** `args[key]` as Unix seconds: the start of a UTC date (YYYY-MM-DD), a UTC
 * time (YYYY-MM-DDTHH:MM:SSZ), or a span back from now (7d, 2w, 3m, 1y; a
 * month is 30 days). */
export function searchTime(args: Args, key: string) {
  const value = text(args[key]);
  if (value === undefined) return undefined;
  const ago = /^(\d{1,4})([dwmy])$/i.exec(value);
  if (ago)
    return (
      Math.floor(Date.now() / 1000) -
      Number(ago[1]) * (AGO[(ago[2] as string).toLowerCase()] as number) * 86400
    );
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const ms = Date.parse(day ? `${value}T00:00:00Z` : value);
  // The round trip rejects other forms and impossible dates such as 02-30.
  if (
    !(day || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) ||
    Number.isNaN(ms) ||
    utc(ms / 1000) !== (day ? `${value}T00:00:00Z` : value)
  )
    throw new Error(
      `${key} must be a date (YYYY-MM-DD), a UTC time (YYYY-MM-DDTHH:MM:SSZ) or a span back from now (7d, 2w, 3m, 1y).`,
    );
  return ms / 1000;
}

/** The words people see before opening a message: a details message's brief,
 * its first paragraph, and an `everyone` message, which the prompt asks to
 * keep to a few sentences and this holds to a looser limit. */
export const SHOWN_WORDS = { details: 50, everyone: 128 } as const;
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

export function checkLength(
  audience: "everyone" | "details" | "agents",
  body: string,
) {
  if (audience === "agents") return;
  // Count what people see: the brief the chat and notifications show.
  const shown = audience === "details" ? detailsBrief(body) : body;
  const count = words(shown);
  const limit = SHOWN_WORDS[audience];
  if (count <= limit) return;
  throw new Error(
    audience === "details"
      ? `The brief, the first paragraph, is ${count} words: keep it to ${limit} and move the rest into later paragraphs.`
      : `This is ${count} words, too long for everyone: say it in a few sentences, or send it as details with a short brief.`,
  );
}

/** The checks Buzz makes on a channel's name, description and lifetime. */
export function checkDetails(name?: string, about?: string, ttl?: number) {
  const errors = detailsDraftErrors({
    name: name ?? "-",
    description: about ?? "",
    visibility: "public",
    ttlSeconds: ttl,
  });
  const error = errors.name ?? errors.description ?? errors.lifetime;
  if (error) throw new Error(error);
}
export const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const isBlank = (value: unknown) => typeof value === "string" && !value.trim();
/** Some models fill in every optional field, sending "" for each one they
 * mean to leave out. Reads a blank one of `fields` as left out. */
export function ignoreBlankFields(args: Args, fields: readonly string[]): Args {
  const checked = { ...args };
  for (const field of fields)
    if (isBlank(checked[field])) delete checked[field];
  return checked;
}
export const list = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
export function localWorkspaces(client: BuzzClient) {
  if (!client.workspaces)
    throw new Error("Workspaces are unavailable on this host");
  return client.workspaces;
}
export function required(args: Args, name: string) {
  const value = args[name];
  if (typeof value !== "string" || !value)
    throw new Error(`${name} is required.`);
  return value;
}
export const bound = (
  value: number | undefined,
  fallback: number,
  max: number,
) => Math.max(1, Math.min(max, Math.floor(value ?? fallback)));
export const time = (seconds: number) =>
  `${new Date(seconds * 1000).toISOString().slice(0, 16)}Z`;
