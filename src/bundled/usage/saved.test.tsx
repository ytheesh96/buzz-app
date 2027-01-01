// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  AgentsSnapshot,
  RegisteredAgentType,
  SessionUsage,
} from "../../features/agents/service";
import { purgeUsageCache } from "../../features/agents/session-usage";
import { relayOrigin } from "../../features/communities/destination";
import { relayPartition } from "../../features/relay/partition";
import { UsagePage } from "./UsagePage";

/** The usage database's entries, which outlive the page as on disk. */
const rows = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../../features/relay/cache-idb", () => ({
  createCacheDatabase: () => ({
    transact: async (
      _mode: string,
      _store: string,
      body: (
        tx: unknown,
        done: (value: unknown) => void,
        then: (range: unknown, next: (cursor: unknown) => void) => void,
      ) => void,
    ) => {
      type Entry = { scope: string; harness: string; key: string };
      let result: unknown;
      const within =
        ([scope, harness, prefix]: string[]) =>
        (id: string) => {
          const [at, by, key] = JSON.parse(id) as [string, string, string];
          return (
            at === scope &&
            (harness === undefined ||
              (by === harness && key.startsWith(prefix ?? "")))
          );
        };
      const store = {
        put: (entry: Entry) =>
          rows.set(
            JSON.stringify([entry.scope, entry.harness, entry.key]),
            structuredClone(entry),
          ),
        delete: (range: string[]) => {
          for (const id of [...rows.keys()].filter(within(range)))
            rows.delete(id);
        },
        openCursor: (range: string[]) =>
          [...rows.keys()].filter(within(range)).map((id) => rows.get(id)),
      };
      body(
        { objectStore: () => store },
        (value) => {
          result = value;
        },
        (found, next) => {
          const values = [...(found as unknown[])];
          const step = () => {
            const value = values.shift();
            next(value ? { value, continue: step } : null);
          };
          step();
        },
      );
      return result;
    },
  }),
}));
vi.stubGlobal("indexedDB", {});
vi.stubGlobal("IDBKeyRange", { bound: (lower: string[]) => lower });
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const agent = (name: string, owner = "f".repeat(64)): Agent =>
  ({
    key: name.padEnd(64, "0"),
    pubkey: name.padEnd(64, "0"),
    name,
    type: "buzz.claude-code/claude",
    owner,
    relay: "wss://relay.example.com",
    place: "here",
    config: {},
  }) as unknown as Agent;
/** A session of `input` tokens at $4 a million, now. */
const session = (id: string, input: number): SessionUsage => {
  const at = new Date().setMinutes(0, 0, 0);
  return {
    id,
    revision: `${id}:${input}`,
    gaps: [],
    title: `Session ${id}`,
    channelId: "chan",
    startedAt: at,
    lastAt: at,
    observations: [
      {
        at,
        model: "claude-opus-5-5",
        tokens: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  };
};
function host(agents: Agent[], usage: RegisteredAgentType["usage"]) {
  const snapshot = { status: "ready", agents } as unknown as AgentsSnapshot;
  const types = [
    { key: "buzz.claude-code/claude", title: "Claude", usage },
  ] as unknown as RegisteredAgentType[];
  return {
    snapshot: () => snapshot,
    types: () => types,
    subscribe: () => () => {},
    conversationReads: () => ({
      connection: snapshot,
      ownerReadable: () => readable,
      subscribeChannels: (listener: () => void) => {
        listed.add(listener);
        return () => listed.delete(listener);
      },
    }),
    relay: () => undefined,
  } as unknown as Agents;
}
/** Whether the owner can read the sessions' channel, and who hears the
 * channel list change. */
let readable = true;
const listed = new Set<() => void>();
/** The scope the usage cache is kept in for `agent`'s community and viewer. */
const scopeOf = ({ relay, owner }: Agent) =>
  relayPartition(relayOrigin(relay), owner);
// Forgets saves not yet written too, which would land in the next test.
afterEach(async () => {
  cleanup();
  await purgeUsageCache(scopeOf(agent("Pixel")));
  rows.clear();
  readable = true;
});
const hero = () => screen.findByRole("region", { name: "Estimated cost" });
const never = () => new Promise<never>(() => {});
/** Shows Usage until Pixel's $3 is saved, then closes it. Without a view
 * scope nothing stays in memory, so the next page starts as after a restart. */
async function visit() {
  const page = render(
    <UsagePage
      agents={host([agent("Pixel")], async () => [session("a", 750_000)])}
      open={vi.fn()}
    />,
  );
  await hero();
  await vi.waitFor(() => expect(rows.size).toBe(1));
  page.unmount();
}

it("shows the saved results while it reads again, then the new ones", async () => {
  await visit();
  // Sessions' requests are too large to keep.
  expect(JSON.stringify([...rows.values()])).not.toContain("observations");
  let finish: (sessions: SessionUsage[]) => void = () => {};
  render(
    <UsagePage
      agents={host(
        [agent("Pixel")],
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )}
      open={vi.fn()}
    />,
  );
  expect(within(await hero()).getByText("$3.00")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toMatch(
    /Updating… Showing results saved .*0 of 1 agents read/,
  );
  expect(screen.getByText("Session a")).toBeTruthy();
  finish([session("a", 750_000), session("b", 250_000)]);
  await vi.waitFor(async () =>
    expect(within(await hero()).getByText("$4.00")).toBeTruthy(),
  );
  expect(screen.queryByText(/results saved/)).toBeNull();
});

it("keeps showing the saved results when nothing can be read", async () => {
  await visit();
  render(
    <UsagePage
      agents={host([agent("Pixel")], () => Promise.reject(new Error("gone")))}
      open={vi.fn()}
    />,
  );
  await screen.findByRole("button", { name: "Try again" }, { timeout: 2000 });
  expect(within(await hero()).getByText("$3.00")).toBeTruthy();
  expect(screen.getByText(/results saved/)).toBeTruthy();
});

it("shows nothing saved to another viewer, or once the cache is cleared", async () => {
  await visit();
  const other = render(
    <UsagePage
      agents={host([agent("Pixel", "e".repeat(64))], never)}
      open={vi.fn()}
    />,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByRole("region", { name: "Estimated cost" })).toBeNull();
  other.unmount();
  await purgeUsageCache(scopeOf(agent("Pixel")));
  render(<UsagePage agents={host([agent("Pixel")], never)} open={vi.fn()} />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByRole("region", { name: "Estimated cost" })).toBeNull();
});

it("drops a saved session's title once the owner can't read its channel", async () => {
  await visit();
  render(<UsagePage agents={host([agent("Pixel")], never)} open={vi.fn()} />);
  await screen.findByText("Session a");
  await vi.waitFor(() => expect(listed.size).toBeGreaterThan(0));
  readable = false;
  act(() => {
    for (const listener of listed) listener();
  });
  expect(screen.queryByText("Session a")).toBeNull();
  expect(within(await hero()).getByText("$3.00")).toBeTruthy();
});

it("shows no empty saved result as if it were current", async () => {
  const empty = render(
    <UsagePage
      agents={host([agent("Pixel")], async () => [])}
      open={vi.fn()}
    />,
  );
  await screen.findByText("No sessions in this period");
  await vi.waitFor(() => expect(rows.size).toBe(1));
  empty.unmount();
  render(<UsagePage agents={host([agent("Pixel")], never)} open={vi.fn()} />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByText("No sessions in this period")).toBeNull();
  expect(screen.getByText("Reading your agents’ sessions…")).toBeTruthy();
});

const choose = async (label: string, option: string) => {
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: label }));
  await user.click(await screen.findByRole("option", { name: option }));
};

it("keeps the filters on screen while a choice with nothing saved is read", async () => {
  await visit();
  render(<UsagePage agents={host([agent("Pixel")], never)} open={vi.fn()} />);
  await hero();
  const period = screen.getByRole("combobox", { name: "Period" });
  await choose("Period", "Today");
  await screen.findByText("Reading your agents’ sessions…");
  expect(await screen.findByRole("combobox", { name: "Period" })).toBe(period);
});

it("keeps a filtered agent's saved results when only that agent fails", async () => {
  const both = [agent("Pixel"), agent("Relay")];
  const read = async ({ name }: Agent) => [
    session(name, name === "Pixel" ? 750_000 : 250_000),
  ];
  const first = render(<UsagePage agents={host(both, read)} open={vi.fn()} />);
  await hero();
  await vi.waitFor(() => expect(rows.size).toBe(1));
  await choose("Agent", "Relay");
  await vi.waitFor(() => expect(rows.size).toBe(2));
  first.unmount();
  render(
    <UsagePage
      agents={host(both, (target) =>
        target.name === "Relay"
          ? Promise.reject(new Error("gone"))
          : read(target),
      )}
      open={vi.fn()}
    />,
  );
  await screen.findByRole("button", { name: "Try again" }, { timeout: 2000 });
  await choose("Agent", "Relay");
  await vi.waitFor(async () =>
    expect(within(await hero()).getByText("$1.00")).toBeTruthy(),
  );
  expect(screen.getByText(/results saved/)).toBeTruthy();
  expect(screen.queryByText("No sessions read")).toBeNull();
});

it("keeps the saved results when the agent list reloads after a failed read", async () => {
  await visit();
  let status = "ready";
  const changes = new Set<() => void>();
  let fail = true;
  const base = host([agent("Pixel")], () =>
    fail ? Promise.reject(new Error("gone")) : never(),
  );
  const ready = base.snapshot();
  let snapshot = ready;
  const agents = {
    ...base,
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      changes.add(listener);
      return () => changes.delete(listener);
    },
  } as unknown as Agents;
  const list = (next: string) =>
    act(async () => {
      status = next;
      snapshot = { ...ready, status } as AgentsSnapshot;
      for (const listener of changes) listener();
    });
  render(<UsagePage agents={agents} open={vi.fn()} />);
  await screen.findByRole("button", { name: "Try again" }, { timeout: 2000 });
  fail = false;
  await list("loading");
  await list("ready");
  expect(within(await hero()).getByText("$3.00")).toBeTruthy();
  expect(screen.getByText(/results saved/)).toBeTruthy();
});
