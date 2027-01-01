// @vitest-environment jsdom
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  AgentsSnapshot,
  RegisteredAgentType,
  SessionUsage,
} from "../../features/agents/service";
import { reportUsage } from "../../features/agents/session-usage";
import { ComposerMenuRow } from "../../features/conversation/ComposerMenuRow";
import type {
  ComposerTool,
  ComposerToolProps,
} from "../../features/conversation/contracts";
import type { Navigation } from "../../features/navigation/controller";
import type { RelayData } from "../../features/relay/service";
import {
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { agentTarget } from "../agents/routes";
import { apply } from "./index";
import { todayStore } from "./today";
import { SHOWN_AGENTS, TodaySpend, TodaySpendRow } from "./TodaySpend";

afterEach(cleanup);

const agent = (
  name: string,
  overrides: Partial<
    Pick<Agent, "pubkey" | "owner" | "relay" | "picture">
  > = {},
): Agent => {
  const pubkey =
    overrides.pubkey ??
    Array.from(name, (ch) => ch.charCodeAt(0).toString(16).padStart(2, "0"))
      .join("")
      .padEnd(64, "0")
      .slice(0, 64);
  const relay = overrides.relay ?? "wss://relay.example.com";
  return {
    key: `${relay}:${pubkey}`,
    pubkey,
    name,
    type: "buzz.claude-code/claude",
    owner: overrides.owner ?? "f".repeat(64),
    relay,
    place: "here",
    config: {},
    ...(overrides.picture !== undefined ? { picture: overrides.picture } : {}),
  } as unknown as Agent;
};

/** One request today that the harness priced itself, or left unpriced. */
const session = (id: string, usd?: number): SessionUsage => {
  const at = new Date().setMinutes(0, 0, 0);
  return {
    id,
    revision: id,
    gaps: [],
    startedAt: at,
    lastAt: at,
    observations: [
      {
        at,
        model: "example-unpriced-model",
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        ...(usd !== undefined ? { cost: { usd, source: "test" } } : {}),
      },
    ],
  };
};

function host(
  agents: Agent[],
  usage: (agent: Agent) => readonly SessionUsage[],
  relays: ReadonlyMap<string, RelayData> = new Map(),
): Agents {
  const snapshot = {
    status: "ready",
    agents,
    running: agents,
  } as unknown as AgentsSnapshot;
  const types = [
    {
      key: "buzz.claude-code/claude",
      title: "Claude",
      usage: async (agent: Agent) => usage(agent),
    },
  ] as unknown as RegisteredAgentType[];
  return {
    snapshot: () => snapshot,
    types: () => types,
    subscribe: () => () => {},
    relay: (key: string) => relays.get(key),
  } as unknown as Agents;
}

function fakeRelay(
  media: (url: string, size: "small") => string | undefined,
  profiles: ReadonlyMap<string, { picture?: string }> = new Map(),
): RelayData {
  const snapshot = {
    status: "ready",
    generation: 1,
    session: {
      media,
      profiles: {
        snapshot: () => profiles,
        subscribe: () => () => {},
      },
    },
  };
  return {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as RelayData;
}

it("shows today's total, each agent's share, and opens Usage or an agent in Agents", async () => {
  const user = userEvent.setup();
  const open = vi.fn<Navigation["open"]>(async () => ({ status: "opened" }));
  const pixel = agent("Pixel", {
    pubkey: "a".repeat(64),
    owner: "1".repeat(64),
    relay: "wss://alpha.example.org",
  });
  const fizz = agent("Fizz", {
    pubkey: "b".repeat(64),
    owner: "2".repeat(64),
    relay: "wss://beta.example.org",
  });
  const spend = new Map([
    ["Pixel", 2.9],
    ["Fizz", 1.38],
  ]);
  const agents = host([pixel, fizz], (entry) => [
    session(entry.name, spend.get(entry.name)),
  ]);
  let tool: ComposerTool | undefined;
  let dispose: (() => void) | undefined;
  apply({
    agents,
    navigation: { open },
    relay: { snapshot: () => ({}), subscribe: () => () => {} },
    settingsCards: { register: () => {} },
    conversation: {
      registerTool: (entry: ComposerTool) => {
        tool = entry;
      },
    },
    effect: (fn: () => () => void) => {
      dispose = fn();
    },
  } as never);
  const Tool = tool?.component;
  if (!Tool) throw new Error("TodaySpend tool was not registered");

  try {
    render(<Tool {...({} as ComposerToolProps)} />);
    await user.click(
      await screen.findByRole("button", {
        name: "Estimated agent spend today: $4.28",
      }),
    );
    const list = await screen.findByRole("list", { name: "By agent" });
    const buttons = within(list).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Pixel, $2.90. Open in Agents",
      "Fizz, $1.38. Open in Agents",
    ]);

    await user.click(
      within(list).getByRole("button", { name: "Fizz, $1.38. Open in Agents" }),
    );
    expect(open).toHaveBeenCalledWith({
      ...agentTarget(fizz.pubkey),
      scope: {
        viewer: fizz.owner,
        communityOrigin: "https://beta.example.org",
      },
    });
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "By agent" })).toBeNull(),
    );

    await user.click(
      screen.getByRole("button", {
        name: "Estimated agent spend today: $4.28",
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Open Usage" }));
    expect(open).toHaveBeenCalledWith({
      version: 1,
      kind: "settings",
      section: "buzz.usage/usage",
    });
  } finally {
    dispose?.();
  }
});

it("resolves each agent's picture through its own community session media", async () => {
  const user = userEvent.setup();
  const alphaUrl = "https://alpha.example.org/media/alpha.png";
  const betaUrl = "https://beta.example.org/media/beta.png";
  const alphaAgent = agent("Nova", {
    pubkey: "a".repeat(64),
    relay: "wss://alpha.example.org",
    picture: alphaUrl,
  });
  const betaAgent = agent("Kestrel", {
    pubkey: "b".repeat(64),
    relay: "wss://beta.example.org",
    picture: betaUrl,
  });
  const noPicAgent = agent("Quill", {
    pubkey: "c".repeat(64),
    relay: "wss://alpha.example.org",
  });
  const unattachedAgent = agent("Flint", {
    pubkey: "d".repeat(64),
    relay: "wss://gamma.example.org",
    picture: "https://gamma.example.org/media/flint.png",
  });

  const alphaRelay = fakeRelay(
    (url, size) =>
      `https://proxy.example/alpha?u=${encodeURIComponent(url)}&size=${size}`,
  );
  const betaRelay = fakeRelay(
    (url, size) =>
      `https://proxy.example/beta?u=${encodeURIComponent(url)}&size=${size}`,
    new Map([
      [
        betaAgent.pubkey,
        { picture: "https://beta.example.org/media/beta-profile.png" },
      ],
    ]),
  );
  const agents = host(
    [alphaAgent, betaAgent, noPicAgent, unattachedAgent],
    (entry) => [session(entry.name, 1)],
    new Map([
      [alphaAgent.key, alphaRelay],
      [betaAgent.key, betaRelay],
      [noPicAgent.key, alphaRelay],
    ]),
  );
  const store = todayStore(agents);
  render(
    <TodaySpend
      store={store}
      agents={agents}
      openAgent={vi.fn()}
      openUsage={vi.fn()}
    />,
  );
  await user.click(
    await screen.findByRole("button", { name: /Estimated agent spend/ }),
  );
  const list = await screen.findByRole("list", { name: "By agent" });
  const rowFor = (name: string) =>
    within(list).getByRole("button", {
      name: `${name}, $1.00. Open in Agents`,
    });

  expect(rowFor("Nova").querySelector("img")?.getAttribute("src")).toBe(
    `https://proxy.example/alpha?u=${encodeURIComponent(alphaUrl)}&size=small`,
  );
  expect(rowFor("Kestrel").querySelector("img")?.getAttribute("src")).toBe(
    `https://proxy.example/beta?u=${encodeURIComponent("https://beta.example.org/media/beta-profile.png")}&size=small`,
  );
  // No picture and remote URLs without a session resolver never mount raw URLs.
  expect(rowFor("Quill").querySelector("img")).toBeNull();
  expect(rowFor("Flint").querySelector("img")).toBeNull();
});

it("opens an agent from the keyboard in the popover and closes it", async () => {
  const user = userEvent.setup();
  const openAgent = vi.fn();
  const nova = agent("Nova", {
    pubkey: "c".repeat(64),
    owner: "3".repeat(64),
    relay: "wss://alpha.example.org",
  });
  const agents = host([nova], () => [session("s", 3.5)]);
  const store = todayStore(agents);
  render(
    <TodaySpend
      store={store}
      agents={agents}
      openAgent={openAgent}
      openUsage={vi.fn()}
    />,
  );

  const trigger = await screen.findByRole("button", {
    name: "Estimated agent spend today: $3.50",
  });
  trigger.focus();
  await user.keyboard("{Enter}");
  const row = await screen.findByRole("button", {
    name: "Nova, $3.50. Open in Agents",
  });
  row.focus();
  await user.keyboard("{Enter}");

  expect(openAgent).toHaveBeenCalledWith(nova);
  await waitFor(() =>
    expect(screen.queryByRole("list", { name: "By agent" })).toBeNull(),
  );
});

it("navigates agent rows with menu keyboard controls in TodaySpendRow", async () => {
  const user = userEvent.setup();
  const openAgent = vi.fn();
  const openUsage = vi.fn();
  const first = agent("Nova", {
    pubkey: "a".repeat(64),
    owner: "1".repeat(64),
    relay: "wss://alpha.example.org",
    picture: "https://alpha.example.org/media/nova.png",
  });
  const second = agent("Kestrel", {
    pubkey: "b".repeat(64),
    owner: "2".repeat(64),
    relay: "wss://beta.example.org",
  });
  const alphaRelay = fakeRelay(
    (url, size) =>
      `https://proxy.example/m?u=${encodeURIComponent(url)}&s=${size}`,
  );
  const agents = host(
    [first, second],
    (entry) => [session(entry.name, entry.name === "Nova" ? 5 : 2)],
    new Map([[first.key, alphaRelay]]),
  );
  const store = todayStore(agents);
  await store.refresh();

  render(
    <MenuRoot defaultOpen>
      <MenuTrigger render={<button type="button">More tools</button>} />
      <MenuPopup>
        <TodaySpendRow
          store={store}
          agents={agents}
          openAgent={openAgent}
          openUsage={openUsage}
          Row={ComposerMenuRow}
        />
      </MenuPopup>
    </MenuRoot>,
  );

  const todayItem = await screen.findByRole("menuitem", { name: /^Today/ });
  await user.hover(todayItem);

  const novaItem = await screen.findByRole("menuitem", {
    name: "Nova, $5.00. Open in Agents",
  });
  const kestrelItem = screen.getByRole("menuitem", {
    name: "Kestrel, $2.00. Open in Agents",
  });
  const usageItem = screen.getByRole("menuitem", { name: "Open Usage" });
  expect(novaItem.querySelector("img")?.getAttribute("src")).toBe(
    `https://proxy.example/m?u=${encodeURIComponent("https://alpha.example.org/media/nova.png")}&s=small`,
  );

  novaItem.focus();
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(kestrelItem);
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(usageItem);
  await user.keyboard("{ArrowUp}{Enter}");

  expect(openAgent).toHaveBeenCalledWith(second);
});

it("marks a total that some unknown cost leaves out, and an unknown agent", async () => {
  const user = userEvent.setup();
  const agents = host([agent("Pixel"), agent("Fizz")], (entry) => [
    session(entry.name, entry.name === "Pixel" ? 1 : undefined),
  ]);
  const store = todayStore(agents);
  render(
    <TodaySpend
      store={store}
      agents={agents}
      openAgent={vi.fn()}
      openUsage={vi.fn()}
    />,
  );
  await user.click(
    await screen.findByRole("button", {
      name: "Estimated agent spend today: about $1.00",
    }),
  );
  expect(
    screen.getByRole("button", { name: "Fizz, unknown. Open in Agents" }),
  ).toBeTruthy();
});

it("lists the costliest agents, and points to Usage for the rest", async () => {
  const user = userEvent.setup();
  const names = Array.from(
    { length: SHOWN_AGENTS + 2 },
    (_, index) => `Agent ${index + 1}`,
  );
  const agents = host(
    names.map((name) => agent(name)),
    (entry) => [session(entry.name, 10 - names.indexOf(entry.name))],
  );
  const store = todayStore(agents);
  render(
    <TodaySpend
      store={store}
      agents={agents}
      openAgent={vi.fn()}
      openUsage={vi.fn()}
    />,
  );
  await user.click(
    await screen.findByRole("button", { name: /Estimated agent spend/ }),
  );
  expect(screen.getAllByRole("listitem")).toHaveLength(SHOWN_AGENTS + 1);
  expect(screen.getByText("2 more")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Usage" })).toBeTruthy();
});

it("keeps row order fixed while open as live spend updates, then re-ranks on reopen", async () => {
  const user = userEvent.setup();
  const list = Array.from({ length: SHOWN_AGENTS + 1 }, (_, index) =>
    agent(`Agent ${index + 1}`, {
      pubkey: String(index + 1)
        .repeat(64)
        .slice(0, 64),
    }),
  );
  const agents = host(list, (entry) => [
    session(entry.name, 6 - list.indexOf(entry)),
  ]);
  const store = todayStore(agents);
  const at = new Date().setMinutes(0, 0, 0);
  const live = (requestId: string, usd: number) => ({
    at,
    requestId,
    model: "example-unpriced-model",
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    cost: { usd, source: "test" },
  });

  try {
    render(
      <TodaySpend
        store={store}
        agents={agents}
        openAgent={vi.fn()}
        openUsage={vi.fn()}
      />,
    );
    await user.click(
      await screen.findByRole("button", { name: /Estimated agent spend/ }),
    );
    const popupList = await screen.findByRole("list", { name: "By agent" });
    const fifth = within(popupList).getByRole("button", {
      name: "Agent 5, $2.00. Open in Agents",
    });
    fifth.focus();

    // Agent 6 overtakes everyone and Agent 2 overtakes Agent 1 while open.
    const second = list[1];
    const sixth = list[5];
    if (!second || !sixth) throw new Error("expected six agents");
    act(() => {
      reportUsage(sixth.key, live("req-6", 20));
      reportUsage(second.key, live("req-2", 10));
    });

    expect(
      within(popupList)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "Agent 1, $6.00. Open in Agents",
      "Agent 2, $15.00. Open in Agents",
      "Agent 3, $4.00. Open in Agents",
      "Agent 4, $3.00. Open in Agents",
      "Agent 5, $2.00. Open in Agents",
    ]);
    expect(document.activeElement).toBe(fifth);
    expect(within(popupList).getByText("1 more")).toBeTruthy();

    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "By agent" })).toBeNull(),
    );
    await user.click(
      screen.getByRole("button", { name: /Estimated agent spend/ }),
    );
    const reopened = await screen.findByRole("list", { name: "By agent" });
    expect(
      within(reopened)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "Agent 6, $21.00. Open in Agents",
      "Agent 2, $15.00. Open in Agents",
      "Agent 1, $6.00. Open in Agents",
      "Agent 3, $4.00. Open in Agents",
      "Agent 4, $3.00. Open in Agents",
    ]);
  } finally {
    store.dispose();
  }
});

it("keeps row order fixed while the tool submenu is open as live spend updates", async () => {
  const user = userEvent.setup();
  const first = agent("Nova", { pubkey: "a".repeat(64) });
  const second = agent("Kestrel", { pubkey: "b".repeat(64) });
  const agents = host([first, second], (entry) => [
    session(entry.name, entry.name === "Nova" ? 5 : 2),
  ]);
  const store = todayStore(agents);
  await store.refresh();

  try {
    render(
      <MenuRoot defaultOpen>
        <MenuTrigger render={<button type="button">More tools</button>} />
        <MenuPopup>
          <TodaySpendRow
            store={store}
            agents={agents}
            openAgent={vi.fn()}
            openUsage={vi.fn()}
            Row={ComposerMenuRow}
          />
        </MenuPopup>
      </MenuRoot>,
    );
    await user.hover(await screen.findByRole("menuitem", { name: /^Today/ }));
    await screen.findByRole("menuitem", {
      name: "Nova, $5.00. Open in Agents",
    });

    act(() => {
      reportUsage(second.key, {
        at: new Date().setMinutes(0, 0, 0),
        requestId: "req-kestrel",
        model: "example-unpriced-model",
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        cost: { usd: 10, source: "test" },
      });
    });

    const items = screen
      .getAllByRole("menuitem")
      .map((item) => item.getAttribute("aria-label"))
      .filter((label): label is string => Boolean(label?.endsWith("Agents")));
    expect(items).toEqual([
      "Nova, $5.00. Open in Agents",
      "Kestrel, $12.00. Open in Agents",
    ]);
  } finally {
    store.dispose();
  }
});

it("shows nothing without an agent on this computer", async () => {
  const usage = vi.fn(() => [session("s", 1)]);
  const agents = host([], usage);
  const store = todayStore(agents);
  const { container } = render(
    <TodaySpend
      store={store}
      agents={agents}
      openAgent={vi.fn()}
      openUsage={vi.fn()}
    />,
  );
  await store.refresh();
  expect(container.textContent).toBe("");
});
