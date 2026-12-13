import type { BuzzClient, BuzzEvent, Memory, Upload } from "../client";
import { HEX, NOTE, tag, text, time } from "./args";
import {
  editedTags,
  quoted as quotedValue,
  readableTags,
} from "../../features/agent-harness/turn-records";
import { imageType } from "../../features/relay/attachment-limits";
import { relayedFromClaim } from "../../features/relay/relayed-from";
import { threadReference } from "../../features/relay/thread-reference";

// Message, note and memory formatting for the Buzz tools' answers.

/** A message's line in a read, omitting what `scope` names, then its other
 * tags. */
export function messageLine(
  event: BuzzEvent,
  name: string | undefined,
  username: string | undefined,
  scope: Readonly<{ channel?: string; root?: string }>,
  /** The agent whose text the owner's account relayed. */
  relayed?: Readonly<{ pubkey: string; display_name?: string }>,
) {
  const channel = tag(event, "h");
  const owner = tag(event, "auth");
  const reference = threadReference(event);
  const thread = reference?.rootId;
  // The rest, but for the thread references the line already names.
  const named = [reference?.rootId, reference?.parentId];
  const tags = readableTags(event.tags).filter(
    ([name, value, , marker]) =>
      name !== "e" ||
      (marker !== "root" && marker !== "reply") ||
      !named.includes(value?.toLowerCase()),
  );
  return [
    event.id,
    `from ${event.pubkey}`,
    name && JSON.stringify(name),
    username && `@${username}`,
    relayed && `relayed_from: ${quotedValue(relayed)}`,
    owner && `claimed owner ${owner}`,
    channel && channel !== scope.channel && `in ${channel}`,
    thread && thread !== scope.root && `re ${thread}`,
    reference &&
      reference.parentId !== thread &&
      `reply_to ${reference.parentId}`,
    tags.length > 0 && `tags ${JSON.stringify(tags)}`,
    `at ${time(event.created_at)}: ${event.content}`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The root of the thread `event` is in, by its NIP-10 markers. */
export function rootOf(event: BuzzEvent) {
  const tags = event.tags.filter(
    (t) => t[0] === "e" && t.length >= 4 && HEX.test(t[1] ?? ""),
  );
  const root = tags.find((t) => t[3] === "root");
  const reply = tags.find((t) => t[3] === "reply");
  return ((root && reply ? root : reply)?.[1] ?? event.id) as string;
}

/** Messages oldest first, each showing its author's latest edit, with the
 * files it leaves (none when it clears them, as the relay serves; the
 * timeline's `foldMessages` still shows the last files) and its custom
 * emoji. */
export function edited(events: readonly BuzzEvent[]) {
  const messages = events.filter((event) => event.kind !== 40003);
  const byId = new Map(messages.map((event) => [event.id, event]));
  const edits = new Map<string, BuzzEvent>();
  for (const event of events)
    if (event.kind === 40003) {
      const target = tag(event, "e");
      const last = target && edits.get(target);
      // Authorship first, so someone else's newer edit hides none.
      if (
        target &&
        byId.get(target)?.pubkey === event.pubkey &&
        (!last || last.created_at < event.created_at)
      )
        edits.set(target, event);
    }
  return messages
    .map((event) => {
      const edit = edits.get(event.id);
      // The shown text's `relayed-from` claim: the edit's, else the original's.
      const relayed = (
        edit && relayedFromClaim({ kind: 9, tags: edit.tags }) ? edit : event
      ).tags.filter(([name]) => name === "relayed-from");
      return edit
        ? {
            ...event,
            content: edit.content,
            tags: [
              ...editedTags(
                event.tags,
                edit.tags,
                (edit.tags.some(([name]) => name === "emoji") ? edit : event)
                  .tags,
              ).filter(([name]) => name !== "relayed-from"),
              ...relayed,
            ],
          }
        : event;
    })
    .sort((a, b) => a.created_at - b.created_at);
}

/** Each author's newest event. */
export function newest(events: readonly BuzzEvent[]) {
  const latest = new Map<string, BuzzEvent>();
  for (const event of events) {
    const seen = latest.get(event.pubkey);
    if (!seen || seen.created_at < event.created_at)
      latest.set(event.pubkey, event);
  }
  return [...latest.values()];
}

export function imeta(upload: Upload) {
  return [
    "imeta",
    `url ${upload.url}`,
    `m ${upload.type}`,
    `x ${upload.sha256}`,
    `size ${upload.size}`,
    ...(["dim", "blurhash", "thumb", "duration"] as const)
      .filter((key) => upload[key] !== undefined)
      .map((key) => `${key} ${upload[key]}`),
  ];
}

/** A draft's picture: uploads the image at `path` as the agent once the
 * draft is valid, giving its URL. */
export function proposedPicture(client: BuzzClient, path: unknown) {
  const file = text(path)?.trim();
  if (!file) return undefined;
  const upload = client.uploadPicture?.bind(client);
  if (!upload)
    throw new Error("Picture proposals are unavailable on this host");
  return async () => {
    const data = await client.read(file);
    // The preparer's own detector, so it never passes an image through.
    const type = imageType(data);
    if (!type)
      throw new Error("picture must be a PNG, JPEG, GIF or WebP image");
    return (await upload(data, type)).url;
  };
}

/** An image or MP4's type, by the file's leading bytes. */
export function sniff(data: Uint8Array) {
  const at = (offset: number, ...bytes: number[]) =>
    bytes.every((byte, index) => data[offset + index] === byte);
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50))
    return "image/webp";
  if (at(4, 0x66, 0x74, 0x79, 0x70)) return "video/mp4";
  return undefined;
}

export function memorySlug(slug: string) {
  const key = slug === "core" || slug.startsWith("mem/") ? slug : `mem/${slug}`;
  if (
    key.length > 255 ||
    !/^(core|mem\/[a-z0-9][a-z0-9_-]{0,63}(\/[a-z0-9][a-z0-9_-]{0,63})*)$/.test(
      key,
    )
  )
    throw new Error(
      `Bad slug ${slug}: use lowercase parts like notes or team/plan.`,
    );
  return key;
}

/** The size the base prompt asks agents to keep `core` under. */
export const CORE_TARGET_BYTES = 10_000;
/** What a memory search shows: entries, lines of each, and characters of a line. */
const SEARCH_ENTRIES = 20;
const SEARCH_LINES = 3;
const SEARCH_LINE_CHARS = 160;

/** A memory's version: the start of the SHA-256 of its text. */
export async function memoryVersion(body: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(body),
  );
  return [...new Uint8Array(digest).slice(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The entries whose slug or text has every word of `q`, newest first, each
 * with a few of its matching lines cut around the first match. Empty when
 * none match. */
export function searchMemory(entries: readonly Memory[], q: string) {
  const words = [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))];
  const found = entries
    .filter((entry) => {
      const all = `${entry.slug}\n${entry.body}`.toLowerCase();
      return words.every((word) => all.includes(word));
    })
    .sort((a, b) => b.createdAt - a.createdAt);
  const shown = found.slice(0, SEARCH_ENTRIES).map((entry) => {
    const lines = entry.body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => words.some((word) => line.toLowerCase().includes(word)))
      .slice(0, SEARCH_LINES)
      .map((line) => `  ${snippet(line, words)}`);
    return [`${entry.slug} ${time(entry.createdAt)}`, ...lines].join("\n");
  });
  const more = found.length - shown.length;
  return [
    ...shown,
    ...(more > 0 ? [`${more} more; add words to q to narrow it.`] : []),
  ].join("\n");
}

/** `line`, cut to `chars` around its first match, or its start without one. */
export function snippet(
  line: string,
  words: readonly string[],
  chars = SEARCH_LINE_CHARS,
) {
  if (line.length <= chars) return line;
  const lower = line.toLowerCase();
  const at = Math.min(
    ...words.map((word) => lower.indexOf(word)).filter((index) => index >= 0),
  );
  const start =
    at === Infinity ? 0 : Math.max(0, Math.min(at - 40, line.length - chars));
  const end = start + chars;
  return `${start ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

/** A note's name, as the CLI allows it. */
export function noteSlug(value: unknown) {
  if (typeof value !== "string" || !/^[a-z0-9._-]{1,80}$/.test(value))
    throw new Error(
      `Bad note name ${String(value)}: use up to 80 of a-z, 0-9, - _ and .`,
    );
  return value;
}

/** Each author's newest version of each note, newest first. */
export function latestNotes(events: readonly BuzzEvent[]) {
  const latest = new Map<string, BuzzEvent>();
  for (const event of events) {
    const name = tag(event, "d");
    if (event.kind !== NOTE || name === undefined) continue;
    const key = `${event.pubkey}:${name}`;
    const seen = latest.get(key);
    // Of two versions from the same second, the lower id is kept.
    if (
      !seen ||
      seen.created_at < event.created_at ||
      (seen.created_at === event.created_at && event.id < seen.id)
    )
      latest.set(key, event);
  }
  return [...latest.values()].sort((a, b) => b.created_at - a.created_at);
}
