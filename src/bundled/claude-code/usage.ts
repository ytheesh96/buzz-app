// The token use of an agent's Claude Code sessions, read from the transcripts
// Claude Code keeps on this computer. Claude Code owns the files; nothing here
// writes them. What each file said is kept, so a later read opens only the
// files changed since, and files older than the read are not opened. A
// changed file is read on from where its last read stopped while it has only
// grown, as Claude Code appends to it.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { READ_LIMIT } from "../../buzz-mcp/app-client";
import { promptSections } from "../../features/agents/activity-transcript";
import type {
  SessionUsage,
  UsageObservation,
} from "../../features/agents/service";
import {
  limited,
  reportUsage,
  revisions,
  type UsageCache,
  withRevision,
} from "../../features/agents/session-usage";
import {
  decode,
  readGrowing,
  type Tail,
  type TranscriptTails,
  VERIFIED_READ_LIMIT,
} from "../../features/agents/transcript-tail";
import {
  keep,
  type Project,
  readProject,
  release,
  savedDigest,
} from "./history";
import type { ClaudeNative } from "./native";
import { type SessionsPlace, workspaceProject } from "./transcript";

type Json = Record<string, unknown>;
/** Files read at once, by every agent's read together: what is read is garbage
 * as soon as it is counted, and two files at once make it faster than the
 * webview collects it. */
const READERS = 1;
const DAY_MS = 24 * 60 * 60_000;
/** MiB per page of a file too large for the app to read whole. */
const PAGE_MIB = 2;

const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const str = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
/** The entry on a line of a file; undefined when it holds none, and null when
 * it is not JSON. */
function entryOf(line: string) {
  if (!line.trim()) return undefined;
  try {
    return object(JSON.parse(line));
  } catch {
    return null;
  }
}
const promptText = (content: unknown) =>
  typeof content === "string"
    ? content
    : (Array.isArray(content) ? content : [])
        .map((block) => str(object(block)?.text))
        .join("\n");

/** Whether the entry is a prompt, not one the harness or a subagent made. */
const prompted = (entry: Json) =>
  entry.type === "user" && !entry.isMeta && !entry.isSidechain;

/** Where the session started in Buzz and for which agent, from its first
 * prompt's context; undefined when Buzz did not start it. */
function buzzStart(prompt: Json) {
  const context = promptSections(
    promptText(object(prompt.message)?.content),
  ).find((section) => section.tag === "context")?.body;
  const field = (name: string) =>
    context?.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1]?.trim();
  const channel = field("Channel");
  if (!channel && field("Session scope") !== "community") return undefined;
  const root = field("Session scope") === "thread" && field("Thread root");
  return {
    agent: field("Agent"),
    ...(field("Session scope") === "community" ? { community: true } : {}),
    ...(channel
      ? { channelId: channel.match(/\(#([^)]+)\)$/)?.[1] ?? channel }
      : {}),
    ...(root ? { root } : {}),
  };
}

const COUNTS = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_input_tokens",
  cacheWrite: "cache_creation_input_tokens",
} as const;

/** What an assistant message says its model request used; undefined when it
 * says nothing, or Claude Code made the message itself. */
function requestUsage(
  message: Json | undefined,
  requestId: string,
  at: number,
) {
  const usage = object(message?.usage);
  const model = str(message?.model);
  if (!usage || !model || model === "<synthetic>") return undefined;
  const counts = {
    ...Object.fromEntries(
      Object.entries(COUNTS).map(([name, field]) => [name, usage[field]]),
    ),
    cacheWrite1h: object(usage.cache_creation)?.ephemeral_1h_input_tokens,
  };
  const id = requestId || str(message?.id);
  const observation: UsageObservation = {
    ...(id ? { requestId: id } : {}),
    at,
    model,
    tokens: Object.fromEntries(
      Object.entries(counts).flatMap(([name, raw]) => {
        const value = count(raw);
        return value === undefined ? [] : [[name, value]];
      }),
    ),
  };
  return observation;
}

/** Reports `agent`'s model request, its subagents' included, from an
 * assistant message of its running Claude Code. The message comes as the
 * request starts to answer, so its output count is not the final one: it is
 * left out as unknown. */
export function reportRequest(agent: string, message: Json) {
  const request = requestUsage(
    object(message.message),
    str(message.request_id),
    Date.now(),
  );
  if (!request) return;
  const { output: _, ...tokens } = request.tokens;
  reportUsage(agent, { ...request, tokens });
}

/** What one transcript file says, kept in place of its text. Each model
 * request once, keyed by its message and request ids when it has them:
 * Claude Code repeats a streamed response's usage on every content block's
 * line. */
export type Digest = Readonly<{
  start?: ReturnType<typeof buzzStart>;
  title?: string;
  unreadable: number;
  /** Its earliest and latest entry times. */
  times?: Readonly<{ first: number; last: number }>;
  observations: readonly (readonly [string | undefined, UsageObservation])[];
  spawned: readonly string[];
}>;

/** Adds the entry's model request to `seen`, once each; `unkeyed` holds
 * the keys made up for those without ids. */
function observe(
  entry: Json,
  seen: Map<string, UsageObservation>,
  unkeyed: Set<string>,
) {
  const message = object(entry.message);
  const at = Date.parse(str(entry.timestamp));
  if (entry.type !== "assistant" || !at) return;
  const observation = requestUsage(message, str(entry.requestId), at);
  if (!observation) return;
  const key = `${str(message?.id)}:${str(entry.requestId)}`;
  if (key === ":") {
    const own = `#${seen.size}`;
    unkeyed.add(own);
    seen.set(own, observation);
  } else seen.set(key, observation);
}

/** What a digester has taken in so far. */
type Digesting = {
  /** Where its first prompt says it was started, once that prompt is read;
   * the prompt itself is not kept. */
  opening?: Readonly<{ start: ReturnType<typeof buzzStart> }> | undefined;
  title?: string | undefined;
  unreadable: number;
  times?: { first: number; last: number } | undefined;
  seen: Map<string, UsageObservation>;
  unkeyed: Set<string>;
  names: string[];
};

/** A file's digest, built from its text in order: whole, or a page of whole
 * lines at a time, carrying on from `from` when given. */
function digester(from?: Readonly<Digesting>, preview?: Json) {
  const state: Digesting = {
    ...from,
    unreadable: from?.unreadable ?? 0,
    times: from?.times && { ...from.times },
    seen: new Map(from?.seen),
    unkeyed: new Set(from?.unkeyed),
    names: [...(from?.names ?? [])],
  };
  let digest: Digest | undefined;
  const add = (entry: Json) => {
    digest = undefined;
    if (!state.opening && prompted(entry))
      state.opening = { start: buzzStart(entry) };
    const at = Date.parse(str(entry.timestamp));
    if (at > 0) {
      state.times ??= { first: at, last: at };
      state.times.first = Math.min(state.times.first, at);
      state.times.last = Math.max(state.times.last, at);
    }
    if (entry.type === "ai-title" && str(entry.aiTitle).trim())
      state.title = str(entry.aiTitle).trim();
    observe(entry, state.seen, state.unkeyed);
    // The subagent the entry records spawning.
    const agentId = str(object(entry.toolUseResult)?.agentId);
    if (/^[\w-]+$/.test(agentId)) state.names.push(`agent-${agentId}`);
  };
  /** Counts a line left unread. */
  const skip = () => {
    state.unreadable += 1;
    digest = undefined;
  };
  if (preview) add(preview);
  return {
    /** A line at a time: what a line says is many times what is kept of it.
     * One that is not JSON is unreadable, but for a partial last line, which
     * is still being written. */
    add(text: string) {
      for (let start = 0; start < text.length; ) {
        const end = text.indexOf("\n", start);
        const entry = entryOf(text.slice(start, end < 0 ? undefined : end));
        if (entry) add(entry);
        else if (entry === null && end >= 0) skip();
        if (end < 0) return;
        start = end + 1;
      }
    },
    skip,
    /** A valid final line counts for this read. Apply it to a snapshot until
     * it is terminated, so the next read can process it again. */
    preview(line: string) {
      const entry = entryOf(line);
      return entry ? digester(state, entry) : undefined;
    },
    digest(): Digest {
      const { opening, title, unreadable, times, seen, unkeyed, names } = state;
      digest ??= {
        start: opening?.start,
        ...(title ? { title } : {}),
        unreadable,
        ...(times && { times: { ...times } }),
        observations: Array.from(
          seen,
          ([key, value]) =>
            [unkeyed.has(key) ? undefined : key, value] as const,
        ),
        spawned: [...names],
      };
      return digest;
    },
  };
}
type Digester = ReturnType<typeof digester>;

function digest(file: string): Digest {
  const digesting = digester();
  digesting.add(file);
  return digesting.digest();
}

/** The digest of a file in `~/.claude/projects` too large for the app to read
 * whole, read once a page at a time. A line larger than the app's read is not
 * decoded: it counts as unreadable, so a page and a line the app could read
 * are the most held at once. Up to `VERIFIED_READ_LIMIT`, streams SHA-256 of
 * complete lines so later refreshes can continue incrementally. */
async function digestPages(
  native: ClaudeNative,
  path: string,
): Promise<Readonly<{ result: Digester; tail?: Tail<Digester> }>> {
  const digesting = digester();
  const size = await native.size(path, "~/.claude/projects");
  let hasher = size <= VERIFIED_READ_LIMIT ? sha256.create() : undefined;
  // The end of the last complete line, and the hash of the file up to it.
  let stop:
    | { end: number; hasher: ReturnType<typeof sha256.create> }
    | undefined;
  // A page ends partway through a line, which the next page finishes.
  let rest = new Uint8Array();
  // Within a line too large to read, dropped up to its end.
  let skipping = false;
  for (let page = 0; ; page++) {
    const start = page * (PAGE_MIB << 20);
    let chunk = await native.readPage(
      path,
      "~/.claude/projects",
      start,
      start + (PAGE_MIB << 20),
    );
    const last = chunk.length < PAGE_MIB << 20;
    if (hasher) {
      if (start + chunk.length > VERIFIED_READ_LIMIT) {
        hasher = undefined;
        stop = undefined;
      } else {
        const end = chunk.lastIndexOf(10) + 1;
        hasher.update(chunk.subarray(0, end));
        if (end) stop = { end: start + end, hasher: hasher.clone() };
        hasher.update(chunk.subarray(end));
      }
    }
    let offset = start - rest.length;
    if (skipping) {
      const end = chunk.indexOf(10);
      if (end < 0) {
        if (last) return { result: digesting };
        continue;
      }
      skipping = false;
      chunk = chunk.subarray(end + 1);
      offset += end + 1;
    }
    const bytes = new Uint8Array(rest.length + chunk.length);
    bytes.set(rest);
    bytes.set(chunk, rest.length);
    // Only the line carried from the page before can be too large: the
    // lines after it are within this page.
    const first = bytes.indexOf(10);
    const large = (first < 0 ? bytes.length : first) > READ_LIMIT;
    if (large) digesting.skip();
    if (large && first < 0) {
      if (last) return { result: digesting };
      skipping = true;
      rest = new Uint8Array();
      continue;
    }
    const end = bytes.lastIndexOf(10) + 1;
    const from = large ? first + 1 : 0;
    digesting.add(decode(bytes.subarray(from, end), offset + from));
    rest = bytes.slice(end);
    if (last)
      return {
        result: digesting.preview(decode(rest, offset + end)) ?? digesting,
        ...(stop && {
          tail: {
            end: stop.end,
            hash: bytesToHex(stop.hasher.digest()),
            state: digesting,
          },
        }),
      };
  }
}

/** A session's usage from its file's digest and its subagents' by name
 * (undefined when one is gone), when Buzz started it for `agent`. A one-off
 * turn's `standalone` session opens with no context, so only the app's record
 * of it says it is the agent's, and it has no channel. */
function combine(
  id: string,
  main: Digest,
  subagents: ReadonlyMap<string, Digest | undefined>,
  agent: string,
  saved: boolean,
  standalone: boolean,
): Omit<SessionUsage, "revision"> | undefined {
  const start = standalone ? undefined : main.start;
  if (!standalone && (!start || (start.agent ? start.agent !== agent : !saved)))
    return undefined;
  const all = [main];
  const gaps: string[] = [];
  for (const subagent of subagents.values()) {
    if (subagent === undefined) gaps.push("A subagent’s transcript is gone");
    else all.push(subagent);
  }
  for (const name of new Set(all.flatMap((file) => file.spawned)))
    if (!subagents.has(name)) gaps.push("A subagent’s transcript is gone");
  const skipped = all.reduce((sum, file) => sum + file.unreadable, 0);
  if (skipped)
    gaps.push(
      `${skipped} transcript line${skipped === 1 ? "" : "s"} unreadable`,
    );
  const times = all.flatMap((file) => file.times ?? []);
  if (!times.length) return undefined;
  const seen = new Map<string, UsageObservation>();
  for (const file of all)
    for (const [key, observation] of file.observations)
      seen.set(key ?? `${seen.size}`, observation);
  return {
    id,
    ...(start?.channelId ? { channelId: start.channelId } : {}),
    ...(start?.root ? { root: start.root } : {}),
    // A community session's generated title may describe any channel it
    // served, not only the one it started in.
    ...(main.title && !start?.community ? { title: main.title } : {}),
    startedAt: Math.min(...times.map((time) => time.first)),
    lastAt: Math.max(...times.map((time) => time.last)),
    gaps,
    observations: [...seen.values()],
  };
}

/** A session file's usage, with its subagents' files by name (undefined when
 * one is gone), when Buzz started it for `agent`. A subagent the session
 * recorded spawning without a file is gone too. A saved session also counts
 * when its prompt does not name an agent, as prompts did before agents were
 * named; a `standalone` one counts whatever its prompt says. */
export function sessionUsage(
  id: string,
  file: string,
  subagents: ReadonlyMap<string, string | undefined>,
  agent: string,
  saved: boolean,
  standalone = false,
): Omit<SessionUsage, "revision"> | undefined {
  return combine(
    id,
    digest(file),
    new Map(
      [...subagents].map(([name, text]) => [
        name,
        text === undefined ? undefined : digest(text),
      ]),
    ),
    agent,
    saved,
    standalone,
  );
}

export type UsageHost = Readonly<{
  native: ClaudeNative;
  /** Where what the files said is kept across restarts. */
  usage?: UsageCache;
}>;

const reader = limited(READERS);
const message = (error: unknown) =>
  error instanceof Error ? error.message : "";
/** Undefined for a file that is gone; otherwise the error is thrown. */
const gone = (error: unknown) => {
  if (/no such file/i.test(message(error))) return undefined;
  throw error;
};

type Stops = TranscriptTails<Digester>;
/** Per project, where the latest read of each transcript stopped. */
const tails = new WeakMap<Project, Stops>();
/** Each session as combined from its files' digests, by agent. */
const combined = revisions<Omit<SessionUsage, "revision"> | undefined>();
const revised = revisions<SessionUsage>();

/** The digest of the transcript at `path` in `project`: read on from where
 * its last read stopped, kept in `stops`, when the file only grew since;
 * otherwise read whole, or in one paged pass when larger than the whole-file
 * limit, anchoring a verified checkpoint up to `VERIFIED_READ_LIMIT`. */
async function readTranscript(
  native: ClaudeNative,
  project: string,
  path: string,
  stops: Stops,
) {
  try {
    const read = await readGrowing(stops, path, {
      readPage: (start, end, hash) =>
        native.readVerifiedPage(
          `./${project}/${path}`,
          "~/.claude/projects",
          start,
          end,
          hash,
        ),
      readWhole: () => native.readFile(`~/.claude/projects/${project}/${path}`),
      readLarge: (error) => {
        if (!/larger than 50 MB/.test(message(error))) throw error;
        return digestPages(native, `./${project}/${path}`);
      },
      limit: VERIFIED_READ_LIMIT,
      coldLimit: READ_LIMIT,
      unread: digester,
      readOn: (state, text, complete) => {
        if (!complete) return state.preview(text) ?? state;
        state.add(text);
        return state;
      },
    });
    return read.digest();
  } catch (error) {
    return gone(error);
  }
}

/** The agent's Buzz sessions in its workspace's Claude Code history, active
 * since `since`. `saved` are the session ids this app saved for it, and
 * `standalone` those it recorded for its one-off turns. */
export async function readUsage(
  host: UsageHost,
  workspace: SessionsPlace,
  agent: string,
  saved: readonly string[],
  since: number,
  signal: AbortSignal,
  standalone: readonly string[] = [],
): Promise<SessionUsage[]> {
  const { native, usage } = host;
  const project = await workspaceProject(native, workspace, signal);
  if (!project) return [];
  const current = await readProject(native, project, {
    since,
    ...(usage && { usage }),
  });
  signal.throwIfAborted();
  // A session it could not search may be the agent's: fail, not undercount.
  if (current.incomplete) throw current.incomplete;
  const named = [...current.starts]
    .filter(([, start]) => start.agent === agent)
    .map(([name]) => name);
  const names = (ids: readonly string[]) =>
    new Set(ids.filter((id) => /^[\w-]+$/.test(id)).map((id) => `${id}.jsonl`));
  const savedNames = names(saved);
  const standaloneNames = names(standalone);
  const stops: Stops = tails.get(current) ?? new Map();
  tails.set(current, stops);
  release(current, since);
  // A deleted file's digest is kept, but it is not read again. One left alone
  // for a day past `since` is read whole if it is written to after all.
  for (const path of stops.keys())
    if (
      !current.listed?.has(path) ||
      (current.files.get(path) ?? -Infinity) < since - DAY_MS
    )
      stops.delete(path);
  const read = (path: string) => {
    let pending = current.digests.get(path);
    if (pending) return pending;
    // A file its saved digest cannot be loaded for is read again. One that is
    // gone has nothing else to read, so the read fails.
    const held = savedDigest(current, project, path).catch((error) => {
      if (current.listed?.has(path)) return undefined;
      throw error;
    });
    pending = held.then(
      (digest) =>
        digest ?? reader(() => readTranscript(native, project, path, stops)),
    );
    current.digests.set(path, pending);
    keep(current, project, path, pending, held, usage);
    // A failed read is tried again next time, and so is a saved digest its
    // cache did not give: the file it was read from may be gone.
    const retry = () => {
      if (current.digests.get(path) === pending) current.digests.delete(path);
    };
    pending.then((digest) => {
      if (!digest && current.saved.has(path)) retry();
    }, retry);
    return pending;
  };
  const found: SessionUsage[] = [];
  const queue = [...new Set([...savedNames, ...standaloneNames, ...named])];
  // One file at a time per worker: a read stopped takes no more files, and
  // ones it started still fill the cache.
  const worker = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      signal.throwIfAborted();
      const id = name.slice(0, -".jsonl".length);
      // Files last written before `since` hold nothing since: they are opened
      // only for a wider read.
      const files = [name, ...(current.subagents.get(id) ?? [])];
      if (files.every((path) => (current.files.get(path) ?? -Infinity) < since))
        continue;
      const main = await read(name);
      if (!main) continue;
      const subagents = new Map<string, Digest | undefined>();
      for (const path of current.subagents.get(id) ?? []) {
        signal.throwIfAborted();
        subagents.set(
          path.slice(path.lastIndexOf("/") + 1, -".jsonl".length),
          await read(path),
        );
      }
      const saved = savedNames.has(name);
      const alone = standaloneNames.has(name);
      // The same digests make the same session: it is not combined or
      // revised again.
      const session = await combined(
        main,
        agent,
        [saved, alone, ...[...subagents].flat()],
        async () => combine(id, main, subagents, agent, saved, alone),
      );
      if (session && session.lastAt >= since)
        found.push(await revised(session, "", [], () => withRevision(session)));
    }
  };
  await Promise.all(Array.from({ length: READERS }, worker));
  signal.throwIfAborted();
  return found.sort((a, b) => b.lastAt - a.lastAt);
}
