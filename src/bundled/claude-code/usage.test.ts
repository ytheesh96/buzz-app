import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionUsage } from "../../features/agents/service";
import {
  onUsageReport,
  withRevision,
} from "../../features/agents/session-usage";
import { manifestProcesses } from "./claude-testing";
import { readUsage, reportRequest, sessionUsage } from "./usage";

// A line larger than this is left unread; small enough for test files.
vi.mock("../../buzz-mcp/app-client", async (original) => ({
  ...(await original<typeof import("../../buzz-mcp/app-client")>()),
  READ_LIMIT: 12 << 20,
}));

const agent = "a".repeat(64);
const other = "b".repeat(64);
const root = "c".repeat(64);
const HOUR = 3_600_000;
const at = (ms: number) =>
  new Date(Date.UTC(2026, 9, 16, 9) + ms).toISOString();
const context = (lines: string[]) =>
  JSON.stringify({
    type: "user",
    timestamp: at(0),
    message: {
      role: "user",
      content: `<context>\n${lines.join("\n")}\n</context>\n\n<buzz-event type="mention">\nContent: hi\n</buzz-event>`,
    },
  });
const threadPrompt = (who = agent) =>
  context([
    "Scope: thread",
    "Session scope: thread",
    "Channel: buzz-app (#chan)",
    `Thread root: ${root}`,
    `Agent: ${who}`,
  ]);
const reply = (
  ms: number,
  id: string,
  usage: Record<string, unknown>,
  model = "claude-opus-5-5",
  extra = {},
) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(ms),
    requestId: `req-${id}`,
    message: { id, model, role: "assistant", content: [], usage },
    ...extra,
  });
const usage = (input: number, output: number, read = 0, write = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
});
const hourWrites = (counts: ReturnType<typeof usage>, hour: number) => ({
  ...counts,
  cache_creation: {
    ephemeral_1h_input_tokens: hour,
    ephemeral_5m_input_tokens: counts.cache_creation_input_tokens - hour,
  },
});

it("observes each streamed request once, with its subagents, unknown counts left out", () => {
  const file = [
    threadPrompt(),
    // Claude Code repeats a response's usage on each content block's line.
    reply(1000, "m1", hourWrites(usage(2, 10, 100, 50), 40)),
    reply(1001, "m1", hourWrites(usage(2, 10, 100, 50), 40)),
    reply(2000, "m2", { input_tokens: 3, output_tokens: 20 }),
    reply(HOUR + 5, "m3", usage(1, 5, 300, 0), "claude-sonnet-5-5"),
    reply(HOUR + 6, "m4", usage(9, 9), "<synthetic>"),
    JSON.stringify({ type: "ai-title", aiTitle: "Port the scroll patch" }),
  ].join("\n");
  const subagent = reply(1500, "s1", usage(4, 40, 400, 0), "claude-haiku-5-5", {
    isSidechain: true,
  });
  const session = sessionUsage(
    "s",
    `${file}\n{"partial`,
    new Map([["agent-s", subagent]]),
    agent,
    false,
  );
  const hour = Date.UTC(2026, 9, 16, 9);
  expect(session).toEqual({
    id: "s",
    channelId: "chan",
    root,
    title: "Port the scroll patch",
    startedAt: hour,
    lastAt: hour + HOUR + 6,
    // The partial last line is still being written: no gap.
    gaps: [],
    observations: [
      {
        requestId: "req-m1",
        at: hour + 1001,
        model: "claude-opus-5-5",
        tokens: {
          input: 2,
          output: 10,
          cacheRead: 100,
          cacheWrite: 50,
          cacheWrite1h: 40,
        },
      },
      // Its cache counts were not recorded, so are unknown.
      {
        requestId: "req-m2",
        at: hour + 2000,
        model: "claude-opus-5-5",
        tokens: { input: 3, output: 20 },
      },
      {
        requestId: "req-m3",
        at: hour + HOUR + 5,
        model: "claude-sonnet-5-5",
        tokens: { input: 1, output: 5, cacheRead: 300, cacheWrite: 0 },
      },
      {
        requestId: "req-s1",
        at: hour + 1500,
        model: "claude-haiku-5-5",
        tokens: { input: 4, output: 40, cacheRead: 400, cacheWrite: 0 },
      },
    ],
  });
});

it("reports a running request without the output count it does not know yet", () => {
  const reported = vi.fn();
  const stop = onUsageReport(reported);
  reportRequest(agent, {
    type: "assistant",
    request_id: "req-1",
    message: {
      id: "msg-1",
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 40,
        cache_read_input_tokens: 900,
        output_tokens: 5,
      },
    },
  });
  stop();
  expect(reported).toHaveBeenCalledExactlyOnceWith(
    agent,
    expect.objectContaining({
      requestId: "req-1",
      model: "claude-opus-5-5",
      tokens: { input: 2, cacheRead: 900, cacheWrite: 40 },
    }),
  );
});

it("reports what it could not read as the snapshot's gaps", () => {
  const work = reply(1000, "m1", usage(1, 1));
  const session = sessionUsage(
    "s",
    [threadPrompt(), "{broken", work, ""].join("\n"),
    new Map([
      ["agent-a", undefined],
      ["agent-b", `{broken\n${work}`],
    ]),
    agent,
    false,
  );
  expect(session?.gaps).toEqual([
    "A subagent’s transcript is gone",
    "2 transcript lines unreadable",
  ]);
});

it("reports a subagent the session spawned whose transcript is gone", () => {
  const work = reply(1000, "m1", usage(1, 1));
  const spawn = (agentId: string) =>
    JSON.stringify({
      type: "user",
      timestamp: at(500),
      toolUseResult: { agentId },
    });
  const file = [threadPrompt(), spawn("kept"), spawn("gone"), work].join("\n");
  expect(
    sessionUsage("s", file, new Map([["agent-kept", work]]), agent, false)
      ?.gaps,
  ).toEqual(["A subagent’s transcript is gone"]);
  expect(
    sessionUsage(
      "s",
      file,
      new Map([
        ["agent-kept", work],
        ["agent-gone", work],
      ]),
      agent,
      false,
    )?.gaps,
  ).toEqual([]);
});

it("keeps only sessions Buzz started for this agent", () => {
  const channelPrompt = context([
    "Scope: channel",
    "Session scope: channel",
    "Channel: chan",
  ]);
  const work = reply(1000, "m1", usage(1, 1));
  expect(
    sessionUsage(
      "s",
      `${threadPrompt(other)}\n${work}`,
      new Map(),
      agent,
      true,
    ),
  ).toBeUndefined();
  // Not a Buzz prompt: the person's own session in the same workspace.
  expect(
    sessionUsage(
      "s",
      `${JSON.stringify({ type: "user", timestamp: at(0), message: { content: "hi" } })}\n${work}`,
      new Map(),
      agent,
      true,
    ),
  ).toBeUndefined();
  // Prompts from before agents were named count only when saved for it.
  expect(
    sessionUsage("s", `${channelPrompt}\n${work}`, new Map(), agent, false),
  ).toBeUndefined();
  expect(
    sessionUsage("s", `${channelPrompt}\n${work}`, new Map(), agent, true),
  ).toMatchObject({
    channelId: "chan",
  });
  expect(
    sessionUsage("s", `${channelPrompt}\n${work}`, new Map(), agent, true),
  ).not.toHaveProperty("root");
});

/** The first prompt of a watch's or timer's one-off turn: it opens with no
 * context, so nothing in the file says whose it is. */
const timerPrompt = JSON.stringify({
  type: "user",
  timestamp: at(0),
  message: { role: "user", content: "Timer: daily\n\nReport ops in #ops." },
});

it("counts a one-off turn's session only when it is recorded as the agent's", () => {
  const file = `${timerPrompt}\n${reply(1000, "m1", usage(1, 1))}`;
  expect(sessionUsage("s", file, new Map(), agent, false)).toBeUndefined();
  const session = sessionUsage("s", file, new Map(), agent, false, true);
  expect(session).toMatchObject({ id: "s", gaps: [] });
  expect(session).not.toHaveProperty("channelId");
  expect(session?.observations).toHaveLength(1);
});

let home: string | undefined;
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

it("finds the agent's sessions with the manifest's processes", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  };
  const recent = Date.UTC(2026, 9, 16, 9);
  write("named.jsonl", `${threadPrompt()}\n${reply(1000, "m1", usage(1, 2))}`);
  write(
    "named/subagents/agent-x.jsonl",
    reply(1500, "s1", usage(3, 4), "claude-opus-5-5", { isSidechain: true }),
  );
  write(
    "theirs.jsonl",
    `${threadPrompt(other)}\n${reply(1000, "m1", usage(1, 2))}`,
  );
  write(
    "saved.jsonl",
    `${context(["Session scope: channel", "Channel: dm"])}\n${reply(1000, "m1", usage(5, 6))}`,
  );
  const sessions = await readUsage(
    desktop(home),
    "~/.buzz",
    agent,
    ["saved", "gone"],
    recent - HOUR,
    new AbortController().signal,
  );
  expect(sessions.map((session) => session.id).sort()).toEqual([
    "named",
    "saved",
  ]);
  const named = sessions.find((session) => session.id === "named");
  expect(named?.observations.map((entry) => entry.tokens)).toEqual([
    { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
  ]);
  expect(named?.gaps).toEqual([]);
  expect(named?.revision).toMatch(/^[0-9a-f]{64}$/);
  // Activity before `since` is left out.
  expect(
    await readUsage(
      desktop(home),
      "~/.buzz",
      agent,
      [],
      recent + 2 * HOUR,
      new AbortController().signal,
    ),
  ).toEqual([]);
});

it("reads the one-off turns recorded for the agent", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  const work = reply(1000, "m1", usage(1, 2));
  writeFileSync(join(project, "once.jsonl"), `${timerPrompt}\n${work}`);
  // Another agent's one-off turn in the same workspace, never recorded here.
  writeFileSync(join(project, "theirs.jsonl"), `${timerPrompt}\n${work}`);
  const sessions = await readUsage(
    desktop(home),
    "~/.buzz",
    agent,
    [],
    0,
    new AbortController().signal,
    ["once", "gone"],
  );
  expect(sessions.map((session) => session.id)).toEqual(["once"]);
  expect(sessions[0]).not.toHaveProperty("channelId");
});

/** A subagent's reply padded with `char` to about `bytes` in its file. */
const padded = (
  ms: number,
  id: string,
  counts: Record<string, unknown>,
  bytes: number,
  char = "x",
) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(ms),
    requestId: `req-${id}`,
    isSidechain: true,
    message: {
      id,
      model: "claude-opus-5-5",
      role: "assistant",
      content: [
        { type: "text", text: char.repeat(bytes / Buffer.byteLength(char)) },
      ],
      usage: counts,
    },
  });
const sidechain = (ms: number, id: string, counts: Record<string, unknown>) =>
  reply(ms, id, counts, "claude-opus-5-5", { isSidechain: true });

/** The session with one subagent whose transcript is `text`, read as the app
 * reads, refusing whole files over 1 MiB. */
async function readLarge(text: string) {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(join(project, "one/subagents"), { recursive: true });
  writeFileSync(
    join(project, "one.jsonl"),
    `${threadPrompt()}\n${reply(1000, "m1", usage(1, 2))}`,
  );
  writeFileSync(join(project, "one/subagents/agent-big.jsonl"), text);
  const host = desktop(home);
  const sessions = await readUsage(
    reading(host, async (path) => {
      if (path.endsWith("agent-big.jsonl"))
        throw new Error(`${path} is larger than 50 MB`);
    }),
    "~/.buzz",
    agent,
    [],
    0,
    new AbortController().signal,
  );
  expect(sessions).toHaveLength(1);
  return sessions[0];
}
const inputs = (session?: SessionUsage) =>
  session?.observations.map((entry) => entry.tokens.input);

it("reads a transcript too large for the app's read a page at a time", async () => {
  const text = [
    sidechain(1500, "s1", usage(3, 4)),
    // Two-byte characters across the first page's end.
    padded(1600, "s2", usage(5, 6), 10 << 20, "é"),
    sidechain(1700, "s3", usage(7, 8)),
    // A streamed response's usage again, on a later page: counted once.
    sidechain(1800, "s1", usage(9, 10)),
  ].join("\n");
  const session = await readLarge(`${text}\n`);
  expect(session?.gaps).toEqual([]);
  expect(session?.observations.map((entry) => entry.tokens)).toEqual([
    { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    { input: 9, output: 10, cacheRead: 0, cacheWrite: 0 },
    { input: 5, output: 6, cacheRead: 0, cacheWrite: 0 },
    { input: 7, output: 8, cacheRead: 0, cacheWrite: 0 },
  ]);
  expect(session?.lastAt).toBe(Date.parse(at(1800)));
});

it("leaves a line larger than the app's read unread, and reads the rest", async () => {
  const unread = ["1 transcript line unreadable"];
  // Completed within a full page, with a full page after it.
  const completed = await readLarge(
    [
      sidechain(1500, "s1", usage(3, 4)),
      padded(1600, "huge", usage(50, 50), 13 << 20),
      padded(1700, "s2", usage(5, 6), 5 << 20),
      sidechain(1800, "s3", usage(7, 8)),
    ].join("\n"),
  );
  expect(completed?.gaps).toEqual(unread);
  expect(inputs(completed)).toEqual([1, 3, 5, 7]);
  // Unfinished at the end of the file.
  const unfinished = await readLarge(
    `${sidechain(1500, "s1", usage(3, 4))}\n${padded(1600, "huge", usage(50, 50), 13 << 20)}`,
  );
  expect(unfinished?.gaps).toEqual(unread);
  expect(inputs(unfinished)).toEqual([1, 3]);
  // Longer than the limit and a page together: dropped as it is read.
  const longer = await readLarge(
    [
      sidechain(1500, "s1", usage(3, 4)),
      padded(1600, "huge", usage(50, 50), 30 << 20),
      sidechain(1800, "s3", usage(7, 8)),
    ].join("\n"),
  );
  expect(longer?.gaps).toEqual(unread);
  expect(inputs(longer)).toEqual([1, 3, 7]);
});

it("reports a too-large transcript gone before its pages are read", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(join(project, "one/subagents"), { recursive: true });
  writeFileSync(
    join(project, "one.jsonl"),
    `${threadPrompt()}\n${reply(1000, "m1", usage(1, 2))}`,
  );
  const big = join(project, "one/subagents/agent-big.jsonl");
  writeFileSync(big, reply(1500, "s1", usage(3, 4)));
  const host = desktop(home);
  const [session] = await readUsage(
    reading(host, async (path) => {
      if (!path.includes("/subagents/")) return;
      rmSync(big, { force: true });
      throw new Error(`${path} is larger than 50 MB`);
    }),
    "~/.buzz",
    agent,
    [],
    0,
    new AbortController().signal,
  );
  expect(session?.gaps).toEqual(["A subagent’s transcript is gone"]);
  expect(session?.observations).toHaveLength(1);
});

it("reads again only the files changed since the last read", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const base = home;
  const project = join(base, ".claude/projects/-Users-me--buzz");
  const write = (path: string, content: string, old = false) => {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
    // Older than a listing looks back.
    const then = new Date(Date.now() - 2 * HOUR);
    if (old) utimesSync(join(project, path), then, then);
  };
  const spawned = JSON.stringify({
    type: "user",
    timestamp: at(500),
    toolUseResult: { agentId: "x" },
  });
  write(
    "one.jsonl",
    `${threadPrompt()}\n${spawned}\n${reply(1000, "m1", usage(1, 2))}`,
    true,
  );
  write(
    "one/subagents/agent-x.jsonl",
    reply(1500, "s1", usage(3, 4), "claude-opus-5-5", { isSidechain: true }),
    true,
  );
  write("theirs.jsonl", `${threadPrompt(other)}`, true);
  const reads: string[] = [];
  const host = desktop(base, reads);
  const read = () =>
    readUsage(host, "~/.buzz", agent, [], 0, new AbortController().signal);
  const ids = async () => (await read()).map((session) => session.id);
  expect(await ids()).toEqual(["one"]);
  expect(reads.sort()).toEqual(["one.jsonl", "one/subagents/agent-x.jsonl"]);
  reads.length = 0;
  expect(await ids()).toEqual(["one"]);
  expect(reads).toEqual([]);
  // A session written to since is read again, and only it.
  appendFileSync(
    join(project, "one.jsonl"),
    `\n${reply(2000, "m3", usage(7, 8))}`,
  );
  const previousTime = new Date(Math.floor(Date.now() / 1000) * 1000);
  utimesSync(join(project, "one.jsonl"), previousTime, previousTime);
  const [one] = await read();
  expect(new Set(reads)).toEqual(new Set(["one.jsonl"]));
  expect(one?.observations.map((entry) => entry.tokens.input)).toEqual([
    1, 7, 3,
  ]);
  reads.length = 0;
  // Sessions started since: only the agent's own is read.
  write("two.jsonl", `${threadPrompt()}\n${reply(HOUR, "m2", usage(5, 6))}`);
  write("theirs-too.jsonl", threadPrompt(other));
  expect(await ids()).toEqual(["two", "one"]);
  expect(reads).toEqual(["two.jsonl"]);
  // A transcript deleted since is remembered, subagents included.
  rmSync(join(project, "one.jsonl"));
  rmSync(join(project, "one/subagents/agent-x.jsonl"));
  reads.length = 0;
  const sessions = await readUsage(
    host,
    "~/.buzz",
    agent,
    [],
    0,
    new AbortController().signal,
  );
  const kept = sessions.find((session) => session.id === "one");
  expect(kept?.gaps).toEqual([]);
  expect(kept?.observations.map((entry) => entry.tokens.input)).toEqual([
    1, 7, 3,
  ]);
  expect(reads).toEqual([]);
  // The same path again, as if it only grew: read whole, since where the
  // deleted file's read stopped is not kept with its usage.
  write(
    "one.jsonl",
    `${threadPrompt()}\n${spawned}\n${reply(1000, "m1", usage(1, 2))}\n${reply(2000, "m3", usage(7, 8))}\n${reply(3000, "m4", usage(9, 9))}\n`,
  );
  utimesSync(join(project, "one.jsonl"), previousTime, previousTime);
  expect((await read()).map(inputs)).toEqual([[5], [1, 7, 9, 3]]);
  expect(reads).toEqual(["one.jsonl"]);
});

/** A transcript in a new home, each write moving its time as the listing
 * sees a change by it; each `read` is checked against a whole read of it. */
function growingTranscript() {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  const path = join(project, "one.jsonl");
  const host = desktop(home);
  let written = Date.now() - HOUR;
  const write = (change: (path: string) => void) => {
    change(path);
    written += 1000;
    utimesSync(path, new Date(written), new Date(written));
  };
  const read = async (standalone: string[] = []) => {
    const found = await readUsage(
      host,
      "~/.buzz",
      agent,
      [],
      0,
      new AbortController().signal,
      standalone,
    );
    const whole = sessionUsage(
      "one",
      readFileSync(path, "utf8"),
      new Map(),
      agent,
      false,
      standalone.length > 0,
    );
    // The same as a read of the whole file, revision included.
    expect(found).toEqual(whole ? [await withRevision(whole)] : []);
    return found[0];
  };
  /** How many times the file was read from its start. */
  const wholeReads = () =>
    host.native.readVerifiedPage.mock.calls.filter(([, , start]) => !start)
      .length;
  return { host, wholeReads, write, read };
}

it("reads a growing transcript on from where it stopped, and whole again once rewritten", async () => {
  const { wholeReads, write, read } = growingTranscript();
  const opening = `${threadPrompt()}\n${JSON.stringify({
    type: "user",
    timestamp: at(500),
    message: { role: "user", content: "x".repeat(8000) },
  })}`;
  const second = reply(2000, "m2", usage(3, 4));
  write((path) =>
    writeFileSync(
      path,
      `${opening}\n${reply(1000, "m1", usage(1, 2))}\n${second.slice(0, 40)}`,
    ),
  );
  const first = await read();
  expect(await read()).toBe(first);
  // Its partial line finished, a streamed request's usage repeated, a line
  // that is not JSON, and a partial line again.
  write((path) =>
    appendFileSync(
      path,
      `${second.slice(40)}\n${reply(3000, "m1", usage(5, 6))}\n{oops\n${reply(4000, "m4", usage(7, 8)).slice(0, 30)}`,
    ),
  );
  const grown = await read();
  expect(wholeReads()).toBe(1);
  expect(inputs(grown)).toEqual([5, 3]);
  expect(grown?.gaps).toEqual(["1 transcript line unreadable"]);
  // Rewritten shorter, then rewritten as long with other usage before where
  // the last read stopped: each is read whole.
  write((path) =>
    writeFileSync(path, `${opening}\n${reply(1000, "m1", usage(9, 9))}\n`),
  );
  await read();
  write((path) =>
    writeFileSync(
      path,
      `${opening}\n${reply(1000, "m1", usage(8, 8))}\n${reply(5000, "m5", usage(2, 2))}\n`,
    ),
  );
  expect(inputs(await read())).toEqual([8, 2]);
  expect(wholeReads()).toBe(3);

  // A replacement can preserve both ends of the old prefix and still rewrite
  // usage in the middle before it appends more data.
  const pad = `${JSON.stringify({ type: "padding", text: "x".repeat(8192) })}\n`;
  const history = `${opening}\n${pad}${reply(2000, "m2", usage(3, 4))}\n${pad}`;
  write((path) => writeFileSync(path, history));
  await read();
  write((path) => {
    const rewritten = history.replace(
      reply(2000, "m2", usage(3, 4)),
      reply(2000, "m2", usage(8, 4)),
    );
    writeFileSync(
      `${path}.replacement`,
      `${rewritten}${reply(6000, "m6", usage(7, 1))}\n`,
    );
    renameSync(`${path}.replacement`, path);
  });
  expect(inputs(await read())).toEqual([8, 7]);
  expect(wholeReads()).toBe(5);
});

it("anchors a checkpoint in one pass over the whole-file limit, tails incrementally, and recovers from edits", async () => {
  const { host, write, read } = growingTranscript();
  const baseReadFile = host.native.readFile.getMockImplementation();
  const baseVerified = host.native.readVerifiedPage.getMockImplementation();
  if (!baseReadFile || !baseVerified) throw new Error("missing mocks");
  const wholeLimit = 12 << 20;
  host.native.readFile.mockImplementation(async (path: string) => {
    const file = await baseReadFile(path);
    if (file.length > wholeLimit)
      throw new Error(`${path} is larger than 50 MB`);
    return file;
  });

  const verifiedStarts: number[] = [];
  host.native.readVerifiedPage.mockImplementation(
    (path, cwd, start, end, hash) => {
      verifiedStarts.push(start);
      return baseVerified(path, cwd, start, end, hash);
    },
  );

  // Build a >12 MiB transcript (over mocked READ_LIMIT) spanning multiple
  // unverified pages with multi-byte UTF-8 and a half-written final line.
  const pad = `${JSON.stringify({ type: "padding", text: "é".repeat(512 << 10) })}\n`;
  const opening = `${threadPrompt()}\n${reply(1000, "m1", usage(1, 2))}\n`;
  const middle = `${reply(2000, "m2", usage(3, 4))}\n`;
  const half = reply(3000, "m3", usage(5, 6));
  const initial = `${opening}${pad.repeat(7)}${middle}${pad.repeat(7)}${half.slice(0, 40)}`;
  write((path) => writeFileSync(path, initial));

  // Cold read over coldLimit stops verified paging at page 0 and runs one
  // unverified pass that saves a checkpoint without re-hashing later pages.
  expect(inputs(await read())).toEqual([1, 3]);
  expect(host.native.readPage).toHaveBeenCalled();
  expect(verifiedStarts).toEqual([0]);
  const checkpoint = Buffer.byteLength(initial) - 40;

  // Finishing the partial line and appending reads only from the checkpoint.
  verifiedStarts.length = 0;
  host.native.readPage.mockClear();
  write((path) =>
    appendFileSync(
      path,
      `${half.slice(40)}\n${reply(4000, "m4", usage(7, 8))}\n`,
    ),
  );
  expect(inputs(await read())).toEqual([1, 3, 5, 7]);
  expect(verifiedStarts).toEqual([checkpoint]);
  expect(host.native.readPage).not.toHaveBeenCalled();

  // An append landing during the verified read retries the same page once
  // and keeps the checkpoint without falling back to a full pass.
  verifiedStarts.length = 0;
  let injected = false;
  host.native.readVerifiedPage.mockImplementation(
    (path, cwd, start, end, hash) => {
      verifiedStarts.push(start);
      if (!injected) {
        injected = true;
        return Promise.reject(new Error("Transcript changed during its read"));
      }
      return baseVerified(path, cwd, start, end, hash);
    },
  );
  const beforeMidRead = Buffer.byteLength(
    `${initial}${half.slice(40)}\n${reply(4000, "m4", usage(7, 8))}\n`,
  );
  write((path) => appendFileSync(path, `${reply(4500, "m4b", usage(8, 1))}\n`));
  expect(inputs(await read())).toEqual([1, 3, 5, 7, 8]);
  expect(verifiedStarts).toEqual([beforeMidRead, beforeMidRead]);
  expect(host.native.readPage).not.toHaveBeenCalled();

  // Restore spy before checking middle edits and crossing the whole-file limit.
  host.native.readVerifiedPage.mockImplementation(
    (path, cwd, start, end, hash) => {
      verifiedStarts.push(start);
      return baseVerified(path, cwd, start, end, hash);
    },
  );

  // Middle edit preserving size fails prefix verification, stops cold paging
  // at page 0, re-reads in one pass, and re-anchors for incremental appends.
  verifiedStarts.length = 0;
  host.native.readPage.mockClear();
  const edited = `${opening}${pad.repeat(7)}${reply(2000, "m2", usage(9, 4))}\n${pad.repeat(7)}${half}\n${reply(4000, "m4", usage(7, 8))}\n${reply(4500, "m4b", usage(8, 1))}\n`;
  write((path) => writeFileSync(path, edited));
  expect(inputs(await read())).toEqual([1, 9, 5, 7, 8]);
  expect(verifiedStarts).toEqual([Buffer.byteLength(edited), 0]);
  expect(host.native.readPage).toHaveBeenCalled();

  verifiedStarts.length = 0;
  host.native.readPage.mockClear();
  write((path) => appendFileSync(path, `${reply(5000, "m5", usage(11, 1))}\n`));
  expect(inputs(await read())).toEqual([1, 9, 5, 7, 8, 11]);
  expect(verifiedStarts).toEqual([Buffer.byteLength(edited)]);
  expect(host.native.readPage).not.toHaveBeenCalled();

  // A multi-page append (>2 MiB) within the 16 MiB warm budget stays on
  // verified tailing instead of triggering a full-file re-read.
  const beforeMedium = Buffer.byteLength(
    `${edited}${reply(5000, "m5", usage(11, 1))}\n`,
  );
  verifiedStarts.length = 0;
  host.native.readPage.mockClear();
  const medium = `${pad.repeat(4)}${reply(6000, "m6", usage(13, 1))}\n`;
  write((path) => appendFileSync(path, medium));
  expect(inputs(await read())).toEqual([1, 9, 5, 7, 8, 11, 13]);
  expect(verifiedStarts[0]).toBe(beforeMedium);
  expect(verifiedStarts.length).toBeGreaterThan(1);
  expect(host.native.readPage).not.toHaveBeenCalled();

  // A single line over one 2 MiB page within the warm budget doubles the
  // verified page size and finishes without falling back to a full pass.
  const beforeLongLine = beforeMedium + Buffer.byteLength(medium);
  verifiedStarts.length = 0;
  host.native.readPage.mockClear();
  const longAppend = `${padded(6500, "m6b", usage(14, 1), 3 << 20)}\n`;
  write((path) => appendFileSync(path, longAppend));
  expect(inputs(await read())).toEqual([1, 9, 5, 7, 8, 11, 13, 14]);
  expect(verifiedStarts).toEqual([beforeLongLine, beforeLongLine]);
  expect(host.native.readPage).not.toHaveBeenCalled();

  // A burst exceeding the 16 MiB warm budget on a file over the whole-file
  // limit stops verified tailing after one page and re-anchors in one pass.
  const beforeBurst = beforeLongLine + Buffer.byteLength(longAppend);
  verifiedStarts.length = 0;
  host.native.readPage.mockClear();
  const burst = `${pad.repeat(17)}${reply(6800, "m6c", usage(16, 1))}\n`;
  write((path) => appendFileSync(path, burst));
  expect(inputs(await read())).toEqual([1, 9, 5, 7, 8, 11, 13, 14, 16]);
  expect(verifiedStarts).toEqual([beforeBurst, 0]);
  expect(host.native.readPage).toHaveBeenCalled();

  verifiedStarts.length = 0;
  host.native.readPage.mockClear();
  write((path) => appendFileSync(path, `${reply(7000, "m7", usage(15, 1))}\n`));
  expect(inputs(await read())).toEqual([1, 9, 5, 7, 8, 11, 13, 14, 16, 15]);
  expect(verifiedStarts).toEqual([beforeBurst + Buffer.byteLength(burst)]);
  expect(host.native.readPage).not.toHaveBeenCalled();

  // Shrinking below the whole-file limit anchors via cold verified pages, and
  // crossing back over with an ordinary append continues incrementally.
  const nearLimit = `${opening}${pad.repeat(11)}${reply(8000, "m8", usage(19, 2))}\n`;
  write((path) => writeFileSync(path, nearLimit));
  expect(inputs(await read())).toEqual([1, 19]);
  verifiedStarts.length = 0;
  host.native.readPage.mockClear();
  write((path) =>
    appendFileSync(path, `${pad}${reply(9000, "m9", usage(21, 2))}\n`),
  );
  expect(inputs(await read())).toEqual([1, 19, 21]);
  expect(verifiedStarts).toEqual([Buffer.byteLength(nearLimit)]);
  expect(host.native.readPage).not.toHaveBeenCalled();
});

it("checkpoints past long lines (between page and read limits, and unreadable ones) and skips checkpointing past 256 MiB", async () => {
  const { host, write, read } = growingTranscript();
  const baseReadFile = host.native.readFile.getMockImplementation();
  const baseVerified = host.native.readVerifiedPage.getMockImplementation();
  const baseSize = host.native.size.getMockImplementation();
  if (!baseReadFile || !baseVerified || !baseSize)
    throw new Error("missing mocks");
  const wholeLimit = 12 << 20;
  host.native.readFile.mockImplementation(async (path: string) => {
    const file = await baseReadFile(path);
    if (file.length > wholeLimit)
      throw new Error(`${path} is larger than 50 MB`);
    return file;
  });

  // 1. A valid 10 MiB line (between 2 MiB page size and mocked 12 MiB
  // READ_LIMIT) in a >12 MiB file is parsed in one pass and checkpointed so
  // later appends stay incremental instead of repeating full scans.
  const pad = `${JSON.stringify({ type: "padding", text: "x".repeat(1 << 20) })}\n`;
  const longLine = [
    threadPrompt(),
    reply(1000, "m1", usage(1, 2)),
    `${pad.repeat(3).trimEnd()}`,
    padded(1600, "m2", usage(5, 6), 10 << 20, "é"),
    reply(1700, "m3", usage(7, 8)),
  ].join("\n");
  write((path) => writeFileSync(path, `${longLine}\n`));
  expect(inputs(await read())).toEqual([1, 5, 7]);
  expect(host.native.readPage).toHaveBeenCalled();

  host.native.readPage.mockClear();
  host.native.readVerifiedPage.mockClear();
  write((path) => appendFileSync(path, `${reply(1800, "m4", usage(9, 1))}\n`));
  expect(inputs(await read())).toEqual([1, 5, 7, 9]);
  expect(host.native.readVerifiedPage).toHaveBeenCalledTimes(1);
  expect(host.native.readPage).not.toHaveBeenCalled();

  // 2. Appending a line over MAX_PAGE (32 MiB) and READ_LIMIT falls back to
  // one pass, skips it as unreadable, and re-anchors so later appends stay fast.
  host.native.readPage.mockClear();
  write((path) =>
    appendFileSync(
      path,
      `${padded(2000, "huge", usage(50, 50), 33 << 20)}\n${reply(3000, "m5", usage(6, 6))}\n`,
    ),
  );
  const afterHuge = await readUsage(
    host,
    "~/.buzz",
    agent,
    [],
    0,
    new AbortController().signal,
  );
  expect(inputs(afterHuge[0])).toEqual([1, 5, 7, 9, 6]);
  expect(afterHuge[0]?.gaps).toEqual(["1 transcript line unreadable"]);
  expect(host.native.readPage).toHaveBeenCalled();

  host.native.readPage.mockClear();
  host.native.readVerifiedPage.mockClear();
  write((path) => appendFileSync(path, `${reply(3100, "m6", usage(4, 2))}\n`));
  const afterHugeTail = await readUsage(
    host,
    "~/.buzz",
    agent,
    [],
    0,
    new AbortController().signal,
  );
  expect(inputs(afterHugeTail[0])).toEqual([1, 5, 7, 9, 6, 4]);
  expect(afterHugeTail[0]?.gaps).toEqual(["1 transcript line unreadable"]);
  expect(host.native.readVerifiedPage).toHaveBeenCalledTimes(1);
  expect(host.native.readPage).not.toHaveBeenCalled();

  // 3. Over the 256 MiB verified limit: reads cleanly without saving a
  // checkpoint, so the next refresh does not try to resume from a saved offset.
  host.native.size.mockResolvedValue(256 * 1024 * 1024 + 1);
  host.native.readFile.mockRejectedValue(
    new Error("file is larger than 50 MB"),
  );
  host.native.readVerifiedPage.mockRejectedValue(
    new Error("Transcript size changed"),
  );
  write((path) =>
    writeFileSync(
      path,
      `${threadPrompt()}\n${pad.repeat(2)}${reply(1000, "m1", usage(3, 3))}\n`,
    ),
  );
  expect(inputs(await read())).toEqual([3]);
  host.native.readVerifiedPage.mockClear();
  write((path) => appendFileSync(path, `${reply(2000, "m2", usage(4, 4))}\n`));
  expect(inputs(await read())).toEqual([3, 4]);
  expect(
    host.native.readVerifiedPage.mock.calls.map(([, , start]) => start),
  ).toEqual([0]);
});

it("reads a growing transcript on from its first prompt's start, not a later prompt's", async () => {
  const { wholeReads, write, read } = growingTranscript();
  // A first prompt without Buzz context.
  const prompt = JSON.stringify({
    type: "user",
    timestamp: at(0),
    message: { role: "user", content: "x".repeat(8000) },
  });
  write((path) =>
    writeFileSync(path, `${prompt}\n${reply(1000, "m1", usage(1, 2))}\n`),
  );
  await read(["one"]);
  // A later prompt with Buzz context does not make it a Buzz session.
  const later = `${threadPrompt()}\n${reply(2000, "m2", usage(3, 4))}\n`;
  write((path) => appendFileSync(path, later));
  expect(inputs(await read(["one"]))).toEqual([1, 3]);
  expect(wholeReads()).toBe(1);
  expect(await read()).toBeUndefined();
});

it("opens after a restart only the files changed since, and skips old ones", async () => {
  const base = mkdtempSync(join(tmpdir(), "claude-usage-"));
  home = base;
  const project = join(base, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  const write = (path: string, content: string, ago: number) => {
    writeFileSync(join(project, path), content);
    const then = new Date(Date.now() - ago);
    utimesSync(join(project, path), then, then);
  };
  write(
    "one.jsonl",
    `${threadPrompt()}\n${reply(1000, "m1", usage(1, 2))}`,
    HOUR,
  );
  write(
    "two.jsonl",
    `${threadPrompt()}\n${reply(1000, "m2", usage(3, 4))}`,
    HOUR,
  );
  write(
    "old.jsonl",
    `${threadPrompt()}\n${reply(1000, "m0", usage(9, 9))}`,
    Date.now() - Date.UTC(2026, 8, 1),
  );
  const cache = usageStore();
  const since = Date.UTC(2026, 9, 16);
  const run = async (reads: string[]) => {
    vi.resetModules();
    const fresh = await import("./usage");
    return fresh.readUsage(
      { ...desktop(base, reads), usage: cache },
      "~/.buzz",
      agent,
      [],
      since,
      new AbortController().signal,
    );
  };
  const first: string[] = [];
  await run(first);
  expect(first.sort()).toEqual(["one.jsonl", "two.jsonl"]);
  appendFileSync(
    join(project, "two.jsonl"),
    `\n${reply(2000, "m3", usage(5, 6))}`,
  );
  const second: string[] = [];
  const sessions = await run(second);
  expect(second).toEqual(["two.jsonl"]);
  expect(sessions.map((session) => session.id).sort()).toEqual(["one", "two"]);
});

it("searches from its own time when a wider read joins a narrower listing", async () => {
  const base = mkdtempSync(join(tmpdir(), "claude-usage-"));
  home = base;
  const project = join(base, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  const write = (path: string, id: string, ago: number) => {
    writeFileSync(
      join(project, path),
      `${threadPrompt()}\n${reply(1000, id, usage(1, 2))}`,
    );
    const then = new Date(Date.UTC(2026, 9, 16, 9) - ago);
    utimesSync(join(project, path), then, then);
  };
  write("new.jsonl", "m1", 0);
  const { readUsage: read } = await import("./usage");
  const host = desktop(base);
  const since = (ago: number) =>
    read(
      host,
      "~/.buzz",
      agent,
      [],
      Date.UTC(2026, 9, 16, 9) - ago,
      new AbortController().signal,
    );
  await since(100 * HOUR);
  // Copied in with its old time kept, after the wide read listed.
  write("old.jsonl", "m0", 50 * HOUR);
  const [, wide] = await Promise.all([since(2 * HOUR), since(100 * HOUR)]);
  expect(wide.map((session) => session.id).sort()).toEqual(["new", "old"]);
});

it("restores each community's cache once, after a read without one, and saves only to the reader's", async () => {
  const base = mkdtempSync(join(tmpdir(), "claude-usage-"));
  home = base;
  const project = join(base, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "one.jsonl"),
    `${threadPrompt()}\n${reply(1000, "m1", usage(1, 2))}`,
  );
  writeFileSync(
    join(project, "gone.jsonl"),
    `${threadPrompt()}\n${reply(1000, "m2", usage(3, 4))}`,
  );
  const ours = usageStore();
  const theirs = usageStore();
  let module = await import("./usage");
  let host = desktop(base);
  const read = (cache?: ReturnType<typeof usageStore>) =>
    module.readUsage(
      { ...host, ...(cache ? { usage: cache } : {}) },
      "~/.buzz",
      agent,
      [],
      0,
      new AbortController().signal,
    );
  await read(ours);
  rmSync(join(project, "gone.jsonl"));
  // After a restart, a transcript read first, without a cache.
  vi.resetModules();
  module = await import("./usage");
  host = desktop(base);
  await read();
  const ids = async (cache?: ReturnType<typeof usageStore>) =>
    (await read(cache)).map((session) => session.id).sort();
  expect(await ids(ours)).toEqual(["gone", "one"]);
  const saved = new Map(ours.entries);
  await read(theirs);
  appendFileSync(
    join(project, "one.jsonl"),
    `\n${reply(2000, "m3", usage(5, 6))}`,
  );
  await read(theirs);
  expect(ours.entries).toEqual(saved);
});

it("restores once for agents read together after a restart, reading and saving nothing again", async () => {
  const base = mkdtempSync(join(tmpdir(), "claude-usage-"));
  home = base;
  const project = join(base, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "one.jsonl"),
    `${threadPrompt()}\n${reply(1000, "m1", usage(1, 2))}`,
  );
  writeFileSync(
    join(project, "gone.jsonl"),
    `${threadPrompt(other)}\n${reply(1000, "m2", usage(3, 4))}`,
  );
  const cache = usageStore();
  const run = async (reads: string[]) => {
    vi.resetModules();
    const fresh = await import("./usage");
    const host = { ...desktop(base, reads), usage: cache };
    const read = (who: string) =>
      fresh.readUsage(
        host,
        "~/.buzz",
        who,
        [],
        0,
        new AbortController().signal,
      );
    return Promise.all([read(agent), read(other)]);
  };
  await run([]);
  rmSync(join(project, "gone.jsonl"));
  cache.save.mockClear();
  const reads: string[] = [];
  const [mine, theirs] = await run(reads);
  expect(reads).toEqual([]);
  expect(cache.save).not.toHaveBeenCalled();
  expect(mine.map((session) => session.id)).toEqual(["one"]);
  expect(theirs.map((session) => session.id)).toEqual(["gone"]);
});

it("reads the files when its cache cannot be loaded, saving over none of it, and restores on the next read", async () => {
  const base = mkdtempSync(join(tmpdir(), "claude-usage-"));
  home = base;
  const project = join(base, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  const write = (id: string, who: string) =>
    writeFileSync(
      join(project, `${id}.jsonl`),
      `${threadPrompt(who)}\n${reply(1000, id, usage(1, 2))}`,
    );
  write("one", agent);
  write("gone", agent);
  // Another agent's, so this agent's reads never take its digest again.
  write("theirs", other);
  const cache = usageStore();
  let module = await import("./usage");
  let host = desktop(base);
  const read = async (who = agent) =>
    (
      await module.readUsage(
        { ...host, usage: cache },
        "~/.buzz",
        who,
        [],
        0,
        new AbortController().signal,
      )
    )
      .map((session) => session.id)
      .sort();
  await read();
  await read(other);
  rmSync(join(project, "gone.jsonl"));
  const saved = new Map(cache.entries);
  vi.resetModules();
  module = await import("./usage");
  host = desktop(base);
  vi.spyOn(cache, "load").mockRejectedValueOnce(new Error("aborted"));
  expect(await read()).toEqual(["one"]);
  expect(cache.entries).toEqual(saved);
  expect(await read()).toEqual(["gone", "one"]);
});

it("reads a file again when its saved digest cannot be loaded, and fails for one that is gone", async () => {
  const base = mkdtempSync(join(tmpdir(), "claude-usage-"));
  home = base;
  const project = join(base, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  for (const id of ["one", "gone"])
    writeFileSync(
      join(project, `${id}.jsonl`),
      `${threadPrompt()}\n${reply(1000, id, usage(1, 2))}`,
    );
  const cache = usageStore();
  let module = await import("./usage");
  const reads: string[] = [];
  let host = desktop(base);
  const read = async () =>
    (
      await module.readUsage(
        { ...host, usage: cache },
        "~/.buzz",
        agent,
        [],
        0,
        new AbortController().signal,
      )
    )
      .map((session) => session.id)
      .sort();
  await read();
  vi.resetModules();
  module = await import("./usage");
  host = desktop(base, reads);
  // The restore loads; each file's own digest does not.
  const { load } = cache;
  const unreadable = vi
    .spyOn(cache, "load")
    .mockImplementation((harness, prefix, pick) =>
      prefix.endsWith(".jsonl")
        ? Promise.reject(new Error("aborted"))
        : load(harness, prefix, pick),
    );
  expect(await read()).toEqual(["gone", "one"]);
  expect(reads.sort()).toEqual(["gone.jsonl", "one.jsonl"]);
  rmSync(join(project, "gone.jsonl"));
  vi.resetModules();
  module = await import("./usage");
  host = desktop(base);
  await expect(read()).rejects.toThrow("aborted");
  unreadable.mockRestore();
  expect(await read()).toEqual(["gone", "one"]);
});

it("holds little of its transcripts at a time, however many and large", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  const mib = `${JSON.stringify({ type: "padding", text: "x".repeat(1 << 20) })}\n`;
  // Ones the app reads whole, and one too large for it.
  const sizes = [6, 6, 6, 6, 15];
  sizes.forEach((size, index) => {
    writeFileSync(
      join(project, `s${index}.jsonl`),
      `${threadPrompt()}\n${reply(1000, `m${index}`, usage(index, 2))}\n${mib.repeat(size)}${reply(2000, `n${index}`, usage(index, 3))}\n`,
    );
  });
  const { native } = desktop(home);
  let held = 0;
  let most = 0;
  const counted =
    <A extends unknown[], T>(
      read: (...args: A) => Promise<T>,
      bytes: (answer: T) => number,
    ) =>
    async (...args: A) => {
      const answer = await read(...args);
      held += bytes(answer);
      most = Math.max(most, held);
      // As long as a real read takes, so that others overlap it.
      await new Promise((resolve) => setTimeout(resolve, 5));
      held -= bytes(answer);
      return answer;
    };
  const sessions = await readUsage(
    {
      native: {
        ...native,
        readFile: counted(
          async (path: string) => {
            const file = await native.readFile(path);
            if (file.length > 12 << 20)
              throw new Error(`${path} is larger than 50 MB`);
            return file;
          },
          (file) => file.length,
        ),
        readPage: counted(native.readPage, (page) => page.length),
        readVerifiedPage: counted(
          native.readVerifiedPage,
          (page) => page.bytes.length,
        ),
      },
    },
    "~/.buzz",
    agent,
    [],
    0,
    new AbortController().signal,
  );
  expect(sessions.map(inputs).sort()).toEqual(
    sizes.map((_, index) => [index, index]),
  );
  expect(most).toBeLessThanOrEqual(4 << 20);
});

it("holds the usage of earlier days only while a read wants it", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  const today = Date.now() - HOUR;
  const write = (id: string, at: number) => {
    const path = join(project, `${id}.jsonl`);
    writeFileSync(path, `${threadPrompt()}\n${reply(1000, id, usage(1, 2))}`);
    utimesSync(path, new Date(at), new Date(at));
  };
  write("earlier", today - 48 * HOUR);
  write("gone", today - 48 * HOUR);
  write("now", today);
  // Written by a session still going, before the time read since.
  mkdirSync(join(project, "now/subagents"), { recursive: true });
  write("now/subagents/agent-x", today - 48 * HOUR);
  const store = usageStore();
  let module = await import("./usage");
  let host = desktop(home);
  const read = (since: number) =>
    module.readUsage(
      { ...host, usage: store },
      "~/.buzz",
      agent,
      [],
      since,
      new AbortController().signal,
    );
  // The first read's saves fail: what it read is still held.
  const { save } = store;
  store.save = vi.fn();
  const all = await read(0);
  expect(all.map(({ id }) => id).sort()).toEqual(["earlier", "gone", "now"]);
  store.save = save;
  rmSync(join(project, "gone.jsonl"));
  await read(today - HOUR);
  expect(await read(0)).toEqual(all);
  write("gone", today - 48 * HOUR);

  vi.resetModules();
  module = await import("./usage");
  host = desktop(home);
  await read(0);
  // The process that saved them lets go of them too, and loads them again.
  await read(today - HOUR);
  const loads = vi.spyOn(store, "load");
  await read(0);
  expect(loads.mock.calls.map(([, key]) => basename(key)).sort()).toEqual([
    "earlier.jsonl",
    "gone.jsonl",
  ]);
  loads.mockRestore();
  rmSync(join(project, "gone.jsonl"));

  vi.resetModules();
  module = await import("./usage");
  const reads: string[] = [];
  host = desktop(home, reads);
  // What the store gives, watched for as long as something holds it.
  const given: WeakRef<object>[] = [];
  const { load } = store;
  store.load = <T, P = T>(
    harness: string,
    prefix: string,
    pick = (value: T) => value as unknown as P,
  ) =>
    load(harness, prefix, (value: T) => {
      const { digest } = value as { digest?: object };
      if (digest) given.push(new WeakRef(digest));
      return pick(value);
    });
  const held = async () => {
    // A weak reference holds its target until the turn it was made in ends.
    await new Promise((resolve) => setTimeout(resolve));
    collect();
    return given.filter((digest) => digest.deref()).length;
  };
  await read(today - HOUR);
  expect(given.length).toBeGreaterThan(0);
  expect(await held()).toBe(2);
  // Read again unchanged, it loads nothing: the session's older file is held.
  const loaded = given.length;
  await read(today - HOUR);
  expect(given.length).toBe(loaded);
  // A read from earlier finds all of it again, the deleted transcript's too.
  const byId = (sessions: SessionUsage[]) =>
    sessions.sort((a, b) => a.id.localeCompare(b.id));
  expect(byId(await read(0))).toEqual(byId(all));
  expect(reads).toEqual([]);
  await read(today - HOUR);
  expect(await held()).toBe(2);

  // A load that fails once leaves the deleted transcript out of that read only.
  const working = store.load;
  let failed = 0;
  store.load = async (harness, prefix, pick) => {
    if (!prefix.endsWith("/gone.jsonl")) return working(harness, prefix, pick);
    failed += 1;
    return new Map();
  };
  expect((await read(0)).map(({ id }) => id)).not.toContain("gone");
  expect(failed).toBe(1);
  store.load = working;
  expect(byId(await read(0))).toEqual(byId(all));

  // A digest saved of the file at another time is not used.
  await read(today - HOUR);
  for (const [key, entry] of store.entries)
    if (key.endsWith("/earlier.jsonl")) entry.stamp = "1";
  expect(byId(await read(0))).toEqual(byId(all));
  expect(reads).toContain("earlier.jsonl");
});

it("files a session under the agent its opening context names", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  // The event quotes another agent's context on the same line.
  const opening = context([
    "Session scope: channel",
    "Channel: buzz-app (#chan)",
    `Agent: ${agent}`,
  ]).replace("Content: hi", `Content: see Agent: ${other}`);
  writeFileSync(
    join(project, "q.jsonl"),
    `${opening}\n${reply(1000, "m1", usage(1, 2))}`,
  );
  // The same agent in another community is its membership there.
  const away = `${agent}@other.example%3A8443`;
  writeFileSync(
    join(project, "r.jsonl"),
    `${threadPrompt(away)}\n${reply(1000, "m2", usage(1, 2))}`,
  );
  const host = desktop(home);
  const read = (who: string) =>
    readUsage(host, "~/.buzz", who, [], 0, new AbortController().signal);
  expect((await read(agent)).map((session) => session.id)).toEqual(["q"]);
  expect((await read(away)).map((session) => session.id)).toEqual(["r"]);
  expect(await read(other)).toEqual([]);
});

it("shares one listing between agents read together", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  mkdirSync(join(home, ".claude/projects/-Users-me--buzz"), {
    recursive: true,
  });
  const host = desktop(home);
  const signal = new AbortController().signal;
  await Promise.all(
    [agent, other, root].map((who) =>
      readUsage(host, "~/.buzz", who, [], 0, signal),
    ),
  );
  expect(host.native.list).toHaveBeenCalledTimes(1);
});

it("starts no more reads once the read is stopped", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(project, { recursive: true });
  for (let index = 0; index < 20; index += 1)
    writeFileSync(
      join(project, `s${index}.jsonl`),
      `${threadPrompt()}\n${reply(1000, `m${index}`, usage(1, 2))}`,
    );
  const reads: string[] = [];
  const host = desktop(home, reads);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const read = readUsage(
    reading(host, () => held),
    "~/.buzz",
    agent,
    [],
    0,
    controller.signal,
  );
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
  const started = reads.length;
  controller.abort();
  release();
  await expect(read).rejects.toThrow();
  expect(reads).toHaveLength(started);
  expect(started).toBeLessThan(20);
});

it("starts no more subagent reads once the read is stopped", async () => {
  home = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const project = join(home, ".claude/projects/-Users-me--buzz");
  mkdirSync(join(project, "one/subagents"), { recursive: true });
  writeFileSync(
    join(project, "one.jsonl"),
    `${threadPrompt()}\n${reply(1000, "m1", usage(1, 2))}`,
  );
  for (let index = 0; index < 12; index += 1)
    writeFileSync(
      join(project, `one/subagents/agent-${index}.jsonl`),
      reply(1500, `s${index}`, usage(3, 4), "claude-opus-5-5", {
        isSidechain: true,
      }),
    );
  const reads: string[] = [];
  const host = desktop(home, reads);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const read = readUsage(
    // The session's own file reads at once; its subagents' are held.
    reading(host, async (path) => {
      if (path.includes("/subagents/")) await held;
    }),
    "~/.buzz",
    agent,
    [],
    0,
    controller.signal,
  );
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(1));
  const started = reads.length;
  controller.abort();
  release();
  await expect(read).rejects.toThrow();
  expect(reads).toHaveLength(started);
  expect(started).toBeLessThan(13);
});

it("fails rather than undercount when a search fails partway", async () => {
  const native = manifestProcesses(tmpdir());
  native.workspace.mockResolvedValue("/Users/me/.buzz");
  native.list.mockResolvedValue(
    new Map([
      ["s.jsonl", Date.now()],
      ["t.jsonl", Date.now()],
    ]),
  );
  native.starts.mockResolvedValue({
    found: new Map([["s.jsonl", ["Channel: dm", `Agent: ${agent}`]]]),
    failed: new Map([["t.jsonl", "Permission denied"]]),
  });
  await expect(
    readUsage(
      { native },
      "~/.buzz",
      agent,
      [],
      0,
      new AbortController().signal,
    ),
  ).rejects.toThrow("Permission denied");
});

/** The manifest's processes and the app's file read, `~` being `home`;
 * `reads` collects the paths read within the project. */
function desktop(home: string, reads: string[] = []) {
  const native = manifestProcesses(home);
  const readPage = native.readPage.getMockImplementation();
  native.readPage.mockImplementation((path, ...range) => {
    reads.push(path.replace(/^\.\/[^/]+\//, ""));
    if (!readPage) throw new Error("no page reads");
    return readPage(path, ...range);
  });
  const readVerifiedPage = native.readVerifiedPage.getMockImplementation();
  native.readVerifiedPage.mockImplementation((path, ...range) => {
    reads.push(path.replace(/^\.\/[^/]+\//, ""));
    if (!readVerifiedPage) throw new Error("no verified page reads");
    return readVerifiedPage(path, ...range);
  });
  native.readFile.mockImplementation(async (path: string) => {
    reads.push(path.replace(/^~\/\.claude\/projects\/[^/]+\//, ""));
    try {
      return readFileSync(path.replace(/^~/, home));
    } catch (error) {
      // The app's wording for a missing file.
      if ((error as { code?: string }).code === "ENOENT")
        throw new Error(`${path}: No such file`);
      throw error;
    }
  });
  return { native };
}
/** A usage cache that answers later, with new copies, as IndexedDB does. */
function usageStore() {
  const entries = new Map<string, { stamp: string; value: unknown }>();
  return {
    entries,
    async load<T, P = T>(
      _harness: string,
      prefix: string,
      pick: (value: T) => P = (value) => value as unknown as P,
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Map(
        [...entries]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, { stamp, value }]) => [
            key,
            { stamp, value: pick(structuredClone(value) as T) },
          ]),
      );
    },
    save: vi.fn(
      (
        _harness: string,
        key: string,
        stamp: string,
        value: unknown,
        written?: () => void,
      ) => {
        entries.set(key, { stamp, value: structuredClone(value) });
        written?.();
      },
    ),
  };
}

/** `host`, answering its reads of a file it can read whole once `ready`, or
 * with its error. */
const reading = (
  host: ReturnType<typeof desktop>,
  ready: (path: string) => Promise<void>,
) => {
  const after =
    <A extends [string, ...unknown[]], T>(read: (...args: A) => Promise<T>) =>
    async (...args: A) => {
      const answer = read(...args);
      await ready(args[0]);
      return answer;
    };
  return {
    native: {
      ...host.native,
      readFile: after(host.native.readFile),
      readVerifiedPage: after(host.native.readVerifiedPage),
    },
  };
};

it("counts a community lifetime first opened by an unaddressed wake", () => {
  const session = sessionUsage(
    "wake",
    [
      context([
        "Scope: standalone",
        "Session scope: community",
        `Agent: ${agent}`,
      ]),
      reply(1000, "m1", usage(3, 4)),
    ].join("\n"),
    new Map(),
    agent,
    false,
  );
  expect(session?.observations).toHaveLength(1);
  expect(session?.channelId).toBeUndefined();
});

it("leaves out a community session's generated title, which may describe any channel it served", () => {
  const file = [
    context([
      "Scope: channel",
      "Session scope: community",
      "Channel: general (#chan)",
      `Agent: ${agent}`,
    ]),
    reply(1000, "m1", usage(2, 10)),
    JSON.stringify({ type: "ai-title", aiTitle: "Private DM plans" }),
  ].join("\n");
  const session = sessionUsage("s", file, new Map(), agent, false);
  expect(session?.channelId).toBe("chan");
  expect(session?.title).toBeUndefined();
});
