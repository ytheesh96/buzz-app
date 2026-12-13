// Shared fixtures for the agents service test files. Importing this
// module also installs the beforeEach/afterEach/afterAll hooks every
// service test file relies on.
import { createHash } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { afterAll, afterEach, beforeEach, expect, vi } from "vitest";
import type { AgentConfigStore } from "./agent-config";
import { eventDto, type ReadFilter, type RelayEvent } from "../relay/events";
import { keypair, message } from "../relay/testing";
import type { LiveBatch } from "../relay/incoming";
import type { RelaySession } from "../relay/session";
import type { AgentsService, AgentType, Delivery, Trigger } from "./service";
import type {
  DecisionFailure,
  DecisionRequest,
  DecisionResult,
} from "../decisions/service";
import { MENTIONS, PRIVATE_MENTIONS, readCheckpoints } from "./catch-up";
import {
  bot,
  channel,
  event,
  type fakeNative,
  sibling,
  steps,
  viewer,
} from "./service-testing";
import type { Config } from "./service-setup";
import { leaveChannels, proven, records } from "./service.test-mocks";

/** The tag that the echo type's default watch matches. */
export const DEPLOY = ["t", "deploy"];
/** A message the echo type's default watch matches. */
export const deploy = (id: string, patch: Partial<RelayEvent> = {}) =>
  event(id, {
    content: "deploy",
    ...patch,
    tags: [["h", channel], DEPLOY, ...(patch.tags ?? [])],
  });

export const unfinishedDelete = (detail?: string) =>
  `Couldn't finish deleting Echo; it's stopped, but may still appear in some channels.${detail ? ` ${detail}` : ""} Try again.`;
/** An unfinished Delete, with whatever reason its failed step gave. */
export const UNFINISHED =
  /^Couldn't finish deleting Echo; it's stopped, but may still appear in some channels\. .+ Try again\.$/;

/** Explicit operation gates for runner lifecycle regressions. */
export function runnerGate<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

/** Lets every pending promise chain finish: a macrotask runs only after the
 * microtask queue is empty, so this does not depend on how fast runners are. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** The service's synced config state, which tests set as the relay would. */
export const internals = (service: AgentsService) =>
  service as unknown as {
    configStore: AgentConfigStore;
    communityConfigs: Map<string, unknown>;
    records: Record<string, { config: unknown }>;
  };

/** The events native published as an agent, of `kind`, in order. */
export async function published(
  native: ReturnType<typeof fakeNative>,
  kind: number,
) {
  const events = await Promise.all(
    native.publish.mock.results.map(({ value }) => value),
  );
  return events.filter((event) => event.kind === kind);
}

beforeEach(() => {
  vi.useRealTimers();
  steps.length = 0;
  leaveChannels.mockReset();
  leaveChannels.mockImplementation(async () => void steps.push("channels"));
  records.publish.mockReset();
  records.publish.mockImplementation(async () => {});
  records.remove.mockReset();
  records.remove.mockImplementation(async () => void steps.push("record"));
  records.removeAgent.mockReset();
  records.removeAgent.mockImplementation(async () => void steps.push("leave"));
  records.unshare.mockReset();
  records.unshare.mockImplementation(async () => void steps.push("unshare"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
// Services the tests leave running can still log a failed background step
// after the last test; one reaching Vitest as its worker closes fails the run.
afterAll(() => {
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});

/** The imported copy of old Buzz team `id` for `owner` in `community`. */
export const betaTeam = (
  id: string,
  community = "https://relay.example.test",
  owner = viewer,
) =>
  `beta-${createHash("sha256").update(`${id}\n${community}:${owner}`).digest("hex")}`;
export const [alder, birch, carrow] = [bot, sibling, "e".repeat(64)];
export const NAMES: Record<string, string> = {
  [alder]: "Alder",
  [birch]: "Birch",
  [carrow]: "Carrow",
};
/** Old Buzz's Night Shift as native lists it, with these members. */
export const nightShift = (
  members: readonly string[],
  text: { name?: string; instructions?: string } = {},
) => ({
  id: "old-night-shift",
  name: "Night Shift",
  instructions: "Ship small.",
  ...text,
  members: members.map((pubkey) => ({
    pubkey,
    name: NAMES[pubkey] as string,
    source: "installed" as const,
  })),
});
/** Its copy here in `community`, as saved. */
export const savedShift = (members: readonly string[], community?: string) => ({
  id: betaTeam("old-night-shift", community),
  name: "Night Shift",
  instructions: "Ship small.",
  members,
});
export function listsTeam(
  native: ReturnType<typeof fakeNative>,
  team: ReturnType<typeof nightShift>,
) {
  native.portable.mockResolvedValue({
    agents: team.members.map(({ pubkey, name }) => ({
      source: "installed" as const,
      pubkey,
      name,
      relay: "",
    })),
    teams: [team],
    warnings: [],
  });
}
export const importTeam = (service: AgentsService) =>
  service.portTeam({ id: "old-night-shift", type: "example/echo" });
/** The membership native is called with for an agent in the community. */
export const member = (pubkey: string, relay = "wss://relay.example.test") =>
  expect.objectContaining({ pubkey, relay });
export const here = (pubkey: string, relay = "wss://relay.example.test") => ({
  pubkey,
  relay,
  owner: viewer,
  type: "example/echo",
  name: NAMES[pubkey] as string,
  deleted: false,
});

/** A promise and its resolver, for a test to settle when it chooses. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Native TypeSafe: the saved key, and the answers the test sets. */
export function fakeJev(configured = true) {
  let key = configured;
  return {
    status: vi.fn(async () => key),
    setKey: vi.fn(async (_: string) => {
      key = true;
    }),
    clearKey: vi.fn(async () => {
      key = false;
    }),
    decide: vi.fn<(request: DecisionRequest) => Promise<unknown>>(
      async () => yes,
    ),
  };
}
export const answered = (probability: number): DecisionResult => ({
  outcome: "answered",
  backend: "typesafe",
  model: "jev-1.13.0",
  answers: { deploy: { type: "yes_no", probability } },
});
export const yes = answered(0.9);
export const failure = (reason: DecisionFailure): DecisionResult => ({
  outcome: "failed",
  backend: "typesafe",
  reason,
});

export type Answer = DecisionResult;

export const everything = {
  "watch/everything": {
    type: "event",
    interest_id: "default",
    enabled: true,
    since: 1,
    channels: "all",
    kinds: [],
  },
} as const;
export const woke = (run: {
  mock: { calls: readonly (readonly unknown[])[] };
}) =>
  run.mock.calls.map(([input]) =>
    (input as { trigger: { event: RelayEvent } }).trigger.event.id.replace(
      /0+$/,
      "",
    ),
  );

export const chat = {
  "watch/chat": {
    type: "event",
    interest_id: "default",
    enabled: true,
    since: 1,
    channels: [channel],
    kinds: [9],
  },
} as const;
export const author = keypair();
/** An `auth` tag that claims the owner without its signature: it keeps
 * someone else's mention on the mention path, where only the harness's check
 * would refuse it. */
export const forgedAuth = ["auth", viewer, "", "0".repeat(128)];
/** `author`'s message as the owner's, which its tags direct as a mention:
 * the same tags on anyone else's are heard as if untagged. */
export const ownerMessage = (
  ...args: Parameters<typeof message> extends [unknown, ...infer Rest]
    ? Rest
    : never
) => {
  const event = { ...eventDto(message(author, ...args)), pubkey: viewer };
  proven.add(event);
  return event;
};
/** A message in `channel` the relay signed and stored. */
export const posted = (content: string, created_at: number) =>
  eventDto(message(author, channel, content, created_at));
/** What each run heard, a catch-up's events in order. */
export const heard = (run: {
  mock: { calls: readonly (readonly unknown[])[] };
}) =>
  run.mock.calls.flatMap(([input]) => {
    const { trigger } = input as { trigger: Trigger };
    return trigger.type === "catch-up"
      ? trigger.events.map(({ event }) => event.content)
      : trigger.type === "timer"
        ? []
        : trigger.type === "plugin" ||
            trigger.type === "attention" ||
            trigger.type === "source"
          ? [trigger.text]
          : [trigger.event.content];
  });
/** Each run's trigger type, and how many events a catch-up had. */
export const turns = (run: {
  mock: { calls: readonly (readonly unknown[])[] };
}) =>
  run.mock.calls.map(([input]) => {
    const { trigger } = input as { trigger: Trigger };
    return trigger.type === "catch-up"
      ? `catch-up ${trigger.slug} ${trigger.events.length}${trigger.skipped ? " skipped" : ""}`
      : trigger.type;
  });
/** Watch catch-up's reads; `mentionReads` are the mention stream's. */
export const catchUpReads = (session: RelaySession) =>
  vi
    .mocked(session.readRemote)
    .mock.calls.map(([filters]) => filters[0] as ReadFilter)
    .filter((filter) => filter.kinds?.includes(9) && !filter["#p"]);
export const mentionReads = (session: RelaySession) =>
  vi
    .mocked(session.readRemote)
    .mock.calls.map(([filters]) => filters[0] as ReadFilter)
    .filter((filter) => filter["#p"]);
export const nowSeconds = () => Math.floor(Date.now() / 1000);
/** The saved checkpoints of watch streams, without the mention streams'. */
export const watchCheckpoints = (
  storage: Parameters<typeof readCheckpoints>[0],
) =>
  Object.entries(readCheckpoints(storage))
    .filter(
      ([key]) =>
        ![MENTIONS, PRIVATE_MENTIONS].includes(
          (JSON.parse(key) as unknown[])[1] as string,
        ),
    )
    .map(([, checkpoint]) => checkpoint);

export const record = (pubkey: string, patch: Partial<RelayEvent> = {}) =>
  event(`r${pubkey.slice(0, 4)}`, {
    pubkey: viewer,
    kind: 30177,
    content: JSON.stringify({ name: "Far" }),
    tags: [
      ["d", pubkey],
      ["runtime", "example/echo"],
    ],
    ...patch,
  });
export const hostedKey = "e".repeat(64);
export function cloud() {
  const remote = {
    provision: vi.fn(
      async ({
        picture,
      }: {
        name: string;
        picture?: string;
        community: string;
      }): Promise<{ pubkey: string; picture?: string }> => ({
        pubkey: hostedKey,
        ...(picture ? { picture } : {}),
      }),
    ),
    activate: vi.fn(
      async (_: { pubkey: string; auth: readonly string[] }) => {},
    ),
    profile: vi.fn(async (_: { name: string; picture?: string }) => {}),
    remove: vi.fn(
      async (_: { pubkey: string; signal?: AbortSignal }) =>
        void steps.push("provider"),
    ),
  };
  const type: AgentType = {
    id: "cloud",
    title: "Cloud",
    defaults: () => ({ config: {} }),
    remote,
  };
  return { type, remote };
}

/** The handle of the agent's next run, from a mention. */
export async function handleOf(
  run: ReturnType<typeof vi.fn<(delivery: Delivery<Config>) => void>>,
  emit: (batch: LiveBatch) => void,
) {
  emit({
    events: [
      event("hi", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalled());
  return run.mock.calls.at(-1)?.[0].agent as Delivery["agent"];
}

/** Valid tool channel ids for nonmember, cached and unknown metadata. */
export const refusedChannels = [
  "10000000-0000-4000-8000-000000000001",
  "10000000-0000-4000-8000-000000000002",
  "10000000-0000-4000-8000-000000000003",
] as const;
export function watchChannelMetadata(session: RelaySession) {
  const snapshot = session.channels.list();
  vi.spyOn(session.channels, "list").mockReturnValue({
    ...snapshot,
    channels: snapshot.channels.map((row) => ({
      ...row,
      id:
        row.id === "private"
          ? refusedChannels[0]
          : row.id === "saved"
            ? refusedChannels[1]
            : row.id,
    })),
  });
}

export async function sourceCommand(
  service: AgentsService,
  consumer: Context,
  options: {
    signal: AbortSignal;
    channel?: string;
    root?: string;
    cwd?: string;
  },
) {
  let start!: (
    input: Parameters<import("./attention-sources").AttentionSource["run"]>[0],
  ) => void;
  const ready = new Promise<
    Parameters<import("./attention-sources").AttentionSource["run"]>[0]
  >((resolve) => {
    start = resolve;
  });
  consumer.agents.addAttentionSource({
    id: "command",
    run: async (input) => {
      start(input);
      await new Promise<void>((resolve) =>
        input.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  });
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/command": {
        type: "source",
        provider: "consumer/command",
        interest_id: "default",
        enabled: true,
        config: {},
        ...(options.channel === undefined ? {} : { channel: options.channel }),
        ...(options.root === undefined ? {} : { root: options.root }),
      },
    },
  });
  const input = await ready;
  const running = await input.spawn(
    "command",
    options.cwd === undefined ? {} : { cwd: options.cwd },
  );
  options.signal.addEventListener("abort", () => void running.kill(), {
    once: true,
  });
  return { close: () => running.kill() };
}
export const heldCommand = async () => ({
  exited: new Promise<number | null>(() => {}),
  kill: async () => {},
  write: async () => {},
  end: async () => {},
});

// The owner-read tools #2745 and #2881 added, listed here rather than taken
// from the catalog under test.
export const RETIRED_OWNER_TOOLS = [
  "owner_channel_list",
  "owner_channel_get",
  "owner_member_list",
  "owner_read",
  "owner_canvas_get",
  "owner_canvas_history",
];
