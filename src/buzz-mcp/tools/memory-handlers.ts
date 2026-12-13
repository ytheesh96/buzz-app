import type { BuzzEvent } from "../client";
import {
  CORE_TARGET_BYTES,
  latestNotes,
  memorySlug,
  memoryVersion,
  noteSlug,
  searchMemory,
} from "./format";
import type { Handler } from "./actions";
import {
  NOTE,
  bound,
  has,
  optional,
  required,
  tag,
  text,
  time,
  waitUntil,
} from "./args";
import { checkCodeBlocks } from "../code-blocks";

/** The memory and notes tools' handlers. */
export const MEMORY_HANDLERS: Readonly<Record<string, Handler>> = {
  async mem_get(tools, args) {
    const slug = text(args.slug);
    const q = typeof args.q === "string" ? args.q : undefined;
    if (slug && q !== undefined)
      throw new Error("q searches all memory; leave out slug.");
    if (q !== undefined && !q.trim())
      throw new Error("q needs a word to search for.");
    if (!slug) {
      const { entries, partial } = await tools.client.memories();
      const found = q === undefined ? undefined : searchMemory(entries, q);
      const lines =
        found ??
        entries
          .map((entry) => `${entry.slug} ${time(entry.createdAt)}`)
          .join("\n");
      if (!partial)
        return (
          lines ||
          (found === undefined ? "No memory." : `No memory matches ${q}.`)
        );
      if (!lines) throw new Error("Memory could not be read; try again.");
      return `${lines}\nThis ${found === undefined ? "list" : "search"} is incomplete: some memory could not be read.`;
    }
    const key = memorySlug(slug);
    const { entries, partial } = await tools.client.memories(key);
    const body = entries.find((entry) => entry.slug === key)?.body;
    if (body !== undefined)
      return `version: ${await memoryVersion(body)}\n\n${body}`;
    if (partial) throw new Error(`Memory ${key} could not be read; try again.`);
    return `No memory ${key}.`;
  },

  async mem_set(tools, args) {
    const key = memorySlug(required(args, "slug"));
    const body = (await tools.body(args, true)) as string;
    const expected = text(args.expected);
    // A copied mem_get reply would save its header into the entry.
    if (/^version: [0-9a-f]{16}\n/.test(body))
      throw new Error(
        "Leave out the version line from mem_get; pass the version as expected.",
      );
    // A write must be dated after the entry it replaces, so it waits for a
    // read that finds the entry or confirms there is none.
    const { entries, deleted, partial } = await tools.client.memories(
      key,
      true,
    );
    const current = entries.find((entry) => entry.slug === key);
    if (!current && partial)
      throw new Error(`Memory ${key} could not be read; try again.`);
    // Another session of this agent may have written it since this one read
    // it (a session's `core` is a copy from when it started): replacing
    // needs the version it was shown, so nothing it never saw is lost.
    if (!current && expected)
      throw new Error(
        `No memory ${key} to replace; leave out expected to create it.`,
      );
    if (current && !expected)
      throw new Error(
        `${key} exists. Read it with mem_get, keep what still holds, and pass its version as expected.`,
      );
    if (current && expected !== (await memoryVersion(current.body)))
      throw new Error(
        `${key} changed since version ${expected}. Read it again with mem_get, merge your change into it, and pass the new version as expected.`,
      );
    // Recreating a deleted entry follows its tombstone.
    const tombstone = deleted?.find((entry) => entry.slug === key);
    await tools.client.remember(
      key,
      body,
      current?.createdAt ?? tombstone?.createdAt ?? 0,
    );
    // The relay keeps the newest write without checking the version, so only
    // a read shows whether another session's write replaced this one. The
    // read is from the writer, so any head other than this text, even one
    // that restores the text this write replaced, is newer. A read that fails
    // cannot tell.
    const readBack = await tools.client
      .memories(key, true)
      .catch(() => undefined);
    const now = readBack?.entries.find((entry) => entry.slug === key);
    if (now && now.body !== body)
      throw new Error(
        `conflict: ${key} was saved, but another session's write replaced it. Read it again with mem_get, merge your change into it, and pass the new version as expected.`,
      );
    const removed = readBack?.deleted?.find((entry) => entry.slug === key);
    if (removed && removed.createdAt !== tombstone?.createdAt)
      throw new Error(
        `conflict: ${key} was saved, but another session deleted it. Check with mem_get whether it should exist before you write it again.`,
      );
    const saved = `saved; version ${await memoryVersion(body)}`;
    if (key !== "core") return saved;
    const size = new TextEncoder().encode(body).length;
    const amount =
      size < 1000 ? `${size} bytes` : `${(size / 1000).toFixed(1)} KB`;
    return size > CORE_TARGET_BYTES
      ? `${saved}; core is ${amount}, over the ~10 KB target. Move detail you do not need every turn to a mem/ slug.`
      : `${saved}; core is ${amount}.`;
  },

  async mem_rm(tools, args) {
    const key = memorySlug(required(args, "slug"));
    const expected = required(args, "expected");
    // NIP-AE has no tombstone for core; only a write replaces it.
    if (key === "core")
      throw new Error("core cannot be deleted; replace it with mem_set.");
    const { entries, partial } = await tools.client.memories(key, true);
    const current = entries.find((entry) => entry.slug === key);
    if (!current && partial)
      throw new Error(`Memory ${key} could not be read; try again.`);
    if (!current) throw new Error(`No memory ${key}.`);
    // As with mem_set, nothing another session wrote since this one read it
    // is lost.
    if (expected !== (await memoryVersion(current.body)))
      throw new Error(
        `${key} changed since version ${expected}. Read it again with mem_get before you delete it.`,
      );
    await tools.client.remember(key, null, current.createdAt);
    return `deleted ${key}`;
  },

  async notes_get(tools, args) {
    const { client } = tools;
    const name = args.name === undefined ? undefined : noteSlug(args.name);
    const author = optional(args, "author");
    if (name === undefined) {
      if (args.latest !== undefined)
        throw new Error("latest is for reading a note by name.");
      const who = author || "me";
      const topic = optional(args, "tag");
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const notes = latestNotes(
        await client.query([
          {
            kinds: [NOTE],
            ...(who === "all" ? {} : { authors: [await tools.author(who)] }),
            ...(topic ? { "#t": [topic] } : {}),
            limit: bound(limit, 50, 200),
          },
        ]),
      );
      if (!notes.length) return "No notes.";
      const names = await tools.names(notes.map((note) => note.pubkey));
      return notes
        .map(
          (note) =>
            `${tag(note, "d")} ${note.pubkey} ${names.get(note.pubkey) ?? ""} ${time(note.created_at)} ${tag(note, "title") || "(untitled)"}`,
        )
        .join("\n");
    }
    if (args.tag !== undefined || args.limit !== undefined)
      throw new Error("tag and limit are for listing notes, without name.");
    if (author === "all")
      throw new Error("author all is for listing; leave author out instead.");
    if (author && args.latest === true)
      throw new Error("Give author or latest, not both.");
    const notes = latestNotes(
      await client.query([
        {
          kinds: [NOTE],
          "#d": [name],
          ...(author ? { authors: [await tools.author(author)] } : {}),
          limit: 50,
        },
      ]),
    );
    const names = await tools.names(notes.map((note) => note.pubkey));
    if (!notes.length) return `No note ${name}.`;
    if (notes.length > 1 && args.latest !== true)
      throw new Error(
        `${notes.length} authors have a note ${name}; give author or latest.\n${notes
          .map(
            (note) =>
              `${note.pubkey} ${names.get(note.pubkey) ?? ""} ${time(note.created_at)} ${tag(note, "title") || "(untitled)"}`,
          )
          .join("\n")}`,
      );
    const note = notes[0] as BuzzEvent;
    const topics = note.tags.filter((t) => t[0] === "t" && t[1]);
    return [
      `${NOTE}:${note.pubkey}:${name} by ${names.get(note.pubkey) ?? note.pubkey}, ${time(note.created_at)}`,
      `title: ${tag(note, "title") ?? ""}`,
      ...(has(note, "summary") ? [`summary: ${tag(note, "summary")}`] : []),
      ...(topics.length ? [`tags: ${topics.map((t) => t[1]).join(", ")}`] : []),
      "",
      note.content,
    ].join("\n");
  },

  async notes_set(tools, args) {
    const { client } = tools;
    const name = noteSlug(args.name);
    const body = (await tools.body(args, true)) as string;
    if (!body.trim()) throw new Error("A note needs text.");
    await checkCodeBlocks(body);
    const given = (key: string) => {
      const value = args[key];
      if (value !== undefined && typeof value !== "string")
        throw new Error(`${key} must be text.`);
      return value;
    };
    const title = given("title");
    const summary = given("summary");
    if (
      args.tags !== undefined &&
      (!Array.isArray(args.tags) ||
        !args.tags.every((item) => typeof item === "string" && item.trim()))
    )
      throw new Error("tags must be a list of words.");
    // Read from the writer, so a lagging replica cannot hide the version
    // this write replaces or the one it saved.
    const own = {
      kinds: [NOTE],
      authors: [client.pubkey],
      "#d": [name],
      limit: 1,
      consistency: "strong",
    };
    const [prior] = latestNotes(await client.query([own]));
    if (title === undefined && !prior)
      throw new Error("title is required for a new note.");
    const kept = (key: string) =>
      prior?.tags.filter((t) => t[0] === key && t[1]).map((t) => t[1]) ?? [];
    const topics =
      args.tags === undefined
        ? kept("t")
        : (args.tags as string[]).map((t) => t.trim());
    const about = summary ?? (prior && tag(prior, "summary"));
    // The newest version wins, so a write must be dated after the one it
    // replaces.
    const after = prior ? (prior.created_at + 1) * 1000 : 0;
    if (after - Date.now() > 5000)
      throw new Error("The note was just changed; try again.");
    await waitUntil(after);
    const saved = await client.publish({
      kind: NOTE,
      content: body,
      tags: [
        ["d", name],
        ["title", title ?? tag(prior as BuzzEvent, "title") ?? ""],
        ...(about === undefined ? [] : [["summary", about]]),
        ...topics.map((topic) => ["t", topic as string]),
        [
          "published_at",
          kept("published_at")[0] ?? String(Math.floor(Date.now() / 1000)),
        ],
      ],
    });
    // The community accepts a write that loses to another version of the
    // same second, so only a read shows whether this one is the note now.
    const [current] = latestNotes(await client.query([own]));
    if (!current)
      throw new Error(
        `conflict: note ${name} was not found after this write. Read it with notes_get, then write again.`,
      );
    if (current.id !== saved.id)
      throw new Error(
        `conflict: note ${name} now holds another version (${current.id}, ${time(current.created_at)}), not this text. Read it with notes_get, then write again.`,
      );
    return `saved ${NOTE}:${client.pubkey}:${name}`;
  },

  async notes_rm(tools, args) {
    const { client } = tools;
    const name = noteSlug(args.name);
    // Read from the writer, so a lagging replica cannot hide a new note.
    const [mine] = latestNotes(
      await client.query([
        {
          kinds: [NOTE],
          authors: [client.pubkey],
          "#d": [name],
          limit: 1,
          consistency: "strong",
        },
      ]),
    );
    if (!mine) throw new Error(`You have no note ${name}.`);
    // A deletion removes only versions dated at or before it, so it must be
    // dated after the note, even one from a writer whose clock runs ahead.
    const after = (mine.created_at + 1) * 1000;
    if (after - Date.now() > 5000)
      throw new Error("The note was just changed; try again.");
    await waitUntil(after);
    const coordinate = `${NOTE}:${client.pubkey}:${name}`;
    await client.publish({ kind: 5, content: "", tags: [["a", coordinate]] });
    return `deleted ${coordinate}`;
  },
};
