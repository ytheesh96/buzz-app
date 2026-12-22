// @vitest-environment jsdom
// What the desktop's card and popup say, and what their buttons do.
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error plain JavaScript, no types
import { createBuzzPrimitives, ui } from "../self-hosted-agents/ui.js";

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
const { createDesktop, viewProblem } = await import("./desktop.js");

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
  answers = {} as Record<string, Answer>,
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
  const activity = {
    records: [],
    turns: [
      {
        agent,
        turnId: "t1",
        channelId: "c",
        state: working ? "working" : "completed",
        timestamp: 1,
        triggeringEventIds: [message],
      },
    ],
  };
  const session = {
    agentActivity: { subscribe: () => () => {}, snapshot: () => activity },
  };
  const { Icon } = createBuzzPrimitives(React);
  const desktop = (createDesktop as (options: unknown) => Desktop)({
    React,
    client,
    uiKit: ui(React),
    Icon,
    ctx: {
      effect: () => {},
      reflect: { get: () => undefined },
      conversation: {
        ui: {
          Chat: () => null,
          ReviewViewer: ({ title, actions, stage }: Slots) => (
            <section aria-label={String(title)}>
              {actions}
              {stage}
            </section>
          ),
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
      <desktop.DesktopStatusDot agent={{ pubkey: agent }} />
      <desktop.DesktopPopupHost />
    </>,
  );
  const called = (method: string) =>
    calls.filter(([name]) => name === method).map(([, params]) => params);
  return { desktop, called };
}
const button = (name: string) => screen.findByRole("button", { name });
const openPopup = (desktop: Desktop) =>
  React.act(async () =>
    desktop.openDesktop(agent, { turn: { channelId: "c", threadRootId: "" } }),
  );

it("shows the working agent's desktop with one button, Take over", async () => {
  const { called } = setup();
  expect(await screen.findByText("Using its desktop")).toBeVisible();
  expect(screen.getByRole("img", { name: "Scout’s screen" })).toBeVisible();
  expect(
    screen.getByRole("img", { name: "Its desktop is running" }),
  ).toBeVisible();
  // Stop is on the bubble above the card, not here.
  expect(screen.queryByRole("button", { name: /stop/i })).toBeNull();

  fireEvent.click(await button("Take over"));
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
  expect(screen.getByRole("button", { name: "Open" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();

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

it("keeps both stops in the popup's menu, and asks before stopping the desktop", async () => {
  const { desktop, called } = setup();
  await openPopup(desktop);
  fireEvent.click(await button("More desktop actions"));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Stop turn/ }));
  await waitFor(() =>
    expect(called("interrupt")).toMatchObject([
      { pubkey: agent, channelId: "c" },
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

it("says why the desktop can't be shown, and tries again", async () => {
  let fails = true;
  const { desktop } = setup({
    answers: {
      "desktop.view": () => {
        if (fails) throw new Error("buzz-host timed out");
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
  expect(viewProblem("The desktop is off for this agent.")).toBe(
    "The desktop is off for this agent.",
  );
  expect(viewProblem("connect ECONNREFUSED")).toMatch(/didn’t answer/);
});
