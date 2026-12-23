// @vitest-environment jsdom
// What the desktop's card and popup say, and what their buttons do.
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  ReviewViewer,
  type ReviewViewerProps,
} from "../../features/messages/ReviewViewer";
// @ts-expect-error plain JavaScript, no types
import { createBuzzPrimitives, ui } from "../self-hosted-agents/ui.js";
// @ts-expect-error plain JavaScript, no types
import { plainProblem } from "../self-hosted-agents/problems.js";

vi.mock("@novnc/novnc", () => ({
  default: class extends EventTarget {
    viewOnly = true;
    constructor() {
      super();
      setTimeout(() => this.dispatchEvent(new Event("connect")));
    }
    focus() {}
    disconnect() {}
  },
}));

// @ts-expect-error plain JavaScript, no types
const { createDesktop } = await import("./desktop.js");

const agent = "a".repeat(64);
const message = "1".repeat(64);
afterEach(cleanup);

type View = React.ComponentType<Record<string, unknown>>;
type Desktop = {
  DesktopPreview: View;
  DesktopStatusDot: View;
  DesktopPopupHost: View;
  openDesktop(pubkey: string, options: unknown): void;
  setOverlayHost(): void;
};
type Slots = Record<"title" | "actions" | "stage", React.ReactNode> & {
  open?: boolean;
};
type Answer = (params: Record<string, unknown>) => unknown;
function setup({
  working = true,
  lease = null as unknown,
  /** The agent card's dot, which keeps the agent list fresh by itself. */
  dot = true,
  answers = {} as Record<string, Answer>,
  viewer = undefined as React.ComponentType<ReviewViewerProps> | undefined,
} = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const all: Record<string, Answer> = {
    list: () => ({
      agents: [
        {
          pubkey: agent,
          name: "Scout",
          desktop: true,
          desktopRunning: true,
          desktopLease: lease,
        },
      ],
      errors: [],
    }),
    "desktop.snapshot": () => ({
      running: true,
      lastUse: { at: Date.now() + 60_000 },
      image: "data:image/png;base64,AA==",
      etag: "1",
      width: 1280,
      height: 800,
      at: Date.now(),
      lease,
    }),
    "desktop.view": () => ({ ticket: "t", viewer: "v" }),
    "desktop.lease": ({ take }) => ({ mine: take }),
    ...answers,
  };
  const client = {
    subscribe: () => () => {},
    snapshot: () => ({}),
    resolveUrlsForAgent: async () => [{ url: "ws://desktop.example" }],
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push([method, params]);
      return all[method]?.(params) ?? {};
    },
  };
  const turn = (turnId: string, state: string) => ({
    agent,
    turnId,
    channelId: "c",
    state,
    timestamp: 1,
    triggeringEventIds: turnId === "t1" ? [message] : [],
  });
  let activity = {
    records: [],
    turns: [turn("t1", working ? "working" : "completed")],
  };
  const listeners = new Set<() => void>();
  const subscribed: unknown[][] = [];
  const session = {
    agentActivity: {
      subscribe: (listener: () => void, ...scope: unknown[]) => {
        subscribed.push(scope);
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => activity,
    },
  };
  /** The turn ends, and the agent starts another in the same conversation. */
  const nextTurn = () =>
    act(() => {
      activity = {
        records: [],
        turns: [turn("t1", "completed"), turn("t2", "working")],
      };
      for (const listener of [...listeners]) listener();
    });
  const { Icon } = createBuzzPrimitives(React);
  const desktop = (createDesktop as (options: unknown) => Desktop)({
    React,
    client,
    uiKit: ui(React),
    Icon,
    ctx: {
      effect: () => {},
      reflect: {
        get: () => ({ snapshot: () => ({ session }) }),
      },
      conversation: {
        ui: {
          Chat: () => null,
          ReviewViewer:
            viewer ??
            (({ title, actions, stage }: Slots) => (
              <section aria-label={String(title)}>
                {actions}
                {stage}
              </section>
            )),
          AlertDialog: ({ open, title, actions }: Slots) =>
            open ? (
              <div role="alertdialog" aria-label={String(title)}>
                {actions}
              </div>
            ) : null,
        },
      },
    },
  });
  desktop.setOverlayHost();
  render(
    <>
      <desktop.DesktopPreview
        session={session}
        channelId="c"
        message={{ id: message }}
      />
      {dot && <desktop.DesktopStatusDot agent={{ pubkey: agent }} />}
      <desktop.DesktopPopupHost />
    </>,
  );
  const called = (method: string) =>
    calls.filter(([name]) => name === method).map(([, params]) => params);
  return { desktop, called, nextTurn, subscribed };
}
const button = (name: string) => screen.findByRole("button", { name });
const openPopup = (desktop: Desktop) =>
  React.act(async () =>
    desktop.openDesktop(agent, {
      turn: { channelId: "c", threadRootId: "", turnId: "t1" },
    }),
  );

it("a row hears only its own chat's turns start and end", async () => {
  const { subscribed } = setup();
  await screen.findByText("Using its desktop");
  // Without a scope it heard every step of every agent in every chat.
  expect(subscribed).toContainEqual(["c", "requests"]);
  expect(subscribed).not.toContainEqual([]);
});

it("shows the working agent's desktop with one button, Take over", async () => {
  const { called } = setup();
  expect(await screen.findByText("Using its desktop")).toBeVisible();
  expect(screen.getByRole("img", { name: "Scout’s screen" })).toBeVisible();
  expect(
    screen.getByRole("img", { name: "Its desktop is running" }),
  ).toBeVisible();
  // Stop is on the bubble above the card, not here.
  expect(screen.queryByRole("button", { name: /stop/i })).toBeNull();

  // The card names the agent: several cards can offer the same.
  fireEvent.click(await button("Take over Scout’s desktop"));
  expect(await screen.findByText("You have control")).toBeVisible();
  expect(called("desktop.lease")).toMatchObject([
    { pubkey: agent, viewer: "v", take: true },
  ]);
  fireEvent.click(await button("Hand back"));
  expect(await screen.findByText("Live")).toBeVisible();
  expect(called("desktop.lease").at(-1)).toMatchObject({ take: false });
});

it("says when someone else has control, and offers only to open", async () => {
  const { desktop } = setup({
    lease: { holder: "human", viewer_hash: "0123456789ab" },
  });
  expect(await screen.findByText("Someone else has control")).toBeVisible();
  expect(
    screen.getByRole("img", {
      name: "Someone else has control of its desktop",
    }),
  ).toBeVisible();
  expect(
    screen.getByText("Open", { selector: ".buzz-button *" }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: /Take over/ })).toBeNull();

  await openPopup(desktop);
  await waitFor(() =>
    expect(
      screen
        .getAllByRole("status")
        .some((status) => status.textContent === "Someone else has control"),
    ).toBe(true),
  );
});

it("holds the card's place until the first picture, only once the desktop is used", async () => {
  const waiting = setup({
    answers: {
      "desktop.snapshot": ({ since }) =>
        since === Number.MAX_SAFE_INTEGER
          ? { running: true, lastUse: { at: Date.now() + 60_000 } }
          : new Promise(() => {}),
    },
  });
  expect(await screen.findByText("Using its desktop")).toBeVisible();
  expect(screen.queryByRole("img", { name: "Scout’s screen" })).toBeNull();
  expect(waiting.called("desktop.snapshot")).toHaveLength(2);
  cleanup();

  const unused = setup({
    answers: { "desktop.snapshot": () => ({ running: true, lastUse: null }) },
  });
  await waitFor(() =>
    expect(unused.called("desktop.snapshot")).toHaveLength(1),
  );
  expect(screen.queryByText("Scout’s desktop")).toBeNull();
});

it("shows the card when the desktop is first used later in the turn", async () => {
  vi.useFakeTimers();
  try {
    let used = false;
    setup({
      answers: {
        "desktop.snapshot": () => ({
          running: true,
          lastUse: used ? { at: Date.now() + 60_000 } : null,
          image: "data:image/png;base64,AA==",
          width: 1280,
          height: 800,
          at: Date.now(),
        }),
      },
    });
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.queryByText("Scout’s desktop")).toBeNull();
    used = true;
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("img", { name: "Scout’s screen" })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("offers Stop turn only while the turn it was opened from runs", async () => {
  const { desktop, nextTurn } = setup();
  await openPopup(desktop);
  fireEvent.click(await button("More desktop actions"));
  expect(
    await screen.findByRole("menuitem", { name: /^Stop turn/ }),
  ).toBeVisible();
  // Another turn runs there now; stopping the conversation would stop that one.
  nextTurn();
  expect(screen.queryByRole("menuitem", { name: /^Stop turn/ })).toBeNull();
  expect(screen.getByRole("menuitem", { name: /^Stop desktop/ })).toBeVisible();
});

it("keeps who has control current while the popup is open", async () => {
  vi.useFakeTimers();
  try {
    let lease: unknown = { holder: "human", viewer_hash: "0123456789ab" };
    const { desktop } = setup({
      working: false,
      dot: false,
      answers: {
        list: () => ({
          agents: [
            {
              pubkey: agent,
              name: "Scout",
              desktop: true,
              desktopRunning: true,
              desktopLease: lease,
            },
          ],
          errors: [],
        }),
      },
    });
    await openPopup(desktop);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Someone else has control",
    );
    lease = null;
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    expect(screen.getByRole("status")).toHaveTextContent("Live");
  } finally {
    vi.useRealTimers();
  }
});

it("Escape in the popup's menu closes only the menu", async () => {
  const { desktop } = setup({ viewer: ReviewViewer });
  await openPopup(desktop);
  fireEvent.click(await button("More desktop actions"));
  const item = await screen.findByRole("menuitem", { name: /^Stop desktop/ });
  fireEvent.keyDown(item, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  const popup = screen.getByRole("dialog", { name: "Scout’s desktop" });
  fireEvent.keyDown(popup, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("keeps both stops in the popup's menu, and asks before stopping the desktop", async () => {
  const { desktop, called } = setup();
  await openPopup(desktop);
  fireEvent.click(await button("More desktop actions"));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Stop turn/ }));
  await waitFor(() =>
    expect(called("interrupt")).toMatchObject([
      { pubkey: agent, channelId: "c", turnId: "t1" },
    ]),
  );

  fireEvent.click(await button("More desktop actions"));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: /^Stop desktop/ }),
  );
  expect(
    await screen.findByRole("alertdialog", { name: "Stop Scout’s desktop?" }),
  ).toBeVisible();
  expect(called("desktop.stop")).toHaveLength(0);
  fireEvent.click(await button("Stop desktop"));
  await waitFor(() =>
    expect(called("desktop.stop")).toMatchObject([{ pubkey: agent }]),
  );
});

it("says so when the turn it would stop had already ended", async () => {
  const { desktop } = setup({
    answers: {
      interrupt: () => ({ stopped: false, reason: "turn-changed" }),
    },
  });
  await openPopup(desktop);
  fireEvent.click(await button("More desktop actions"));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Stop turn/ }));
  expect(await screen.findByText("That turn already ended.")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says why the desktop can't be shown, and tries again", async () => {
  let fails = true;
  const { desktop } = setup({
    answers: {
      "desktop.view": () => {
        if (fails) throw new Error("Connection to buzz-host closed");
        return { ticket: "t", viewer: "v" };
      },
    },
  });
  await openPopup(desktop);
  expect(await screen.findByText("Can’t show the desktop")).toBeVisible();
  expect(
    screen.getByText(
      "Its machine didn’t answer. Check that it’s on and connected.",
    ),
  ).toBeVisible();
  fails = false;
  fireEvent.click(await button("Try again"));
  expect(await screen.findByText("Live")).toBeVisible();
});

it("keeps a problem that is already plain", () => {
  for (const problem of [
    "The desktop is off for this agent.",
    "This buzz-host token can't open desktops.",
    "The sandbox has no network access.",
  ])
    expect(plainProblem(problem)).toBe(problem);
  expect(plainProblem("connect ECONNREFUSED")).toMatch(/didn’t answer/);
});

/** The rows on the agent's own tabs, over a made-up machine. */
function tabRows({
  running = true,
  machine = { name: "Studio", platform: "linux" } as Record<string, unknown>,
  status = {} as Record<string, unknown>,
} = {}) {
  const calls: string[] = [];
  let on = running;
  const client = {
    subscribe: () => () => {},
    snapshot: () => ({}),
    machineFor: () => machine,
    call: async (method: string) => {
      calls.push(method);
      if (method === "list")
        return {
          agents: [{ pubkey: agent, desktop: true, desktopRunning: on }],
          errors: [],
        };
      if (method === "desktop.status")
        return { enabled: true, running: on, ...status };
      if (method === "desktop.stop") on = false;
      return {};
    },
  };
  const desktop = (
    createDesktop as unknown as (
      options: unknown,
    ) => Desktop & { DesktopActivityRow: View; DesktopSettingsRows: View }
  )({
    React,
    client,
    uiKit: ui(React),
    Icon: createBuzzPrimitives(React).Icon,
    ctx: {
      effect: () => {},
      reflect: { get: () => undefined },
      conversation: { ui: {} },
    },
  });
  desktop.setOverlayHost();
  return { ...desktop, calls };
}
const scout = { pubkey: agent, name: "Scout" };

it("has Open on Activity only while the desktop is on", async () => {
  const on = tabRows();
  const { unmount } = render(<on.DesktopActivityRow agent={scout} />);
  expect(await button("Open Scout’s desktop")).toBeVisible();
  expect(screen.getByText("On now")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Take over/ })).toBeNull();
  unmount();
  const off = tabRows({ running: false });
  const { container } = render(<off.DesktopActivityRow agent={scout} />);
  await waitFor(() => expect(off.calls).toContain("list"));
  await act(async () => {});
  expect(container).toBeEmptyDOMElement();
});

it("has the switch, Open and Stop in Settings, and Stop asks first", async () => {
  const { DesktopSettingsRows, calls } = tabRows();
  render(<DesktopSettingsRows agent={scout} lock={() => {}} />);
  expect(
    await screen.findByRole("switch", { name: "Use a desktop" }),
  ).toBeChecked();
  expect(await button("Open Scout’s desktop")).toBeVisible();
  fireEvent.click(await button("Stop Scout’s desktop"));
  await screen.findByRole("alertdialog", { name: "Stop Scout’s desktop?" });
  expect(calls).not.toContain("desktop.stop");
  fireEvent.click(await button("Stop desktop"));
  expect(await screen.findByText("Off until it’s needed")).toBeVisible();
  expect(calls).toContain("desktop.stop");
});

it.each([
  ["a Mac", { machine: { name: "Studio", platform: "darwin" } }, {}, /a Mac/],
  [
    "a machine without desktops",
    { status: { enabled: false, supported: false } },
    {},
    /^Not available on its machine/,
  ],
  [
    "a friend's machine without the permission",
    { status: { enabled: false } },
    { guest: true, limits: {}, sandboxed: true },
    /hasn’t allowed desktops/,
  ],
])(
  "says why there is no desktop on %s, without a switch",
  async (_, options, access, words) => {
    const { DesktopSettingsRows } = tabRows({ running: false, ...options });
    render(
      <DesktopSettingsRows agent={scout} access={access} lock={() => {}} />,
    );
    expect(await screen.findByText(words)).toBeVisible();
    await act(async () => {});
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  },
);
