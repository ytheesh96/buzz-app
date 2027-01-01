// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { Context } from "@deepseek-ai/cordis";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Panel, PanelContext } from "../../features/panels/service";
import type { EventData, ReadFilter } from "../../features/relay/events";
import { registerPins } from "./pins-panel";

let observers: { notify(): void; nodes: Element[] }[];
beforeEach(() => {
  observers = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      nodes: Element[] = [];
      constructor(notify: () => void) {
        observers.push({ notify, nodes: this.nodes });
      }
      observe(node: Element) {
        this.nodes.push(node);
      }
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const relay = "a".repeat(64);
const viewer = "b".repeat(64);
const pin = "1".repeat(64);
const photo = `https://relay.test/media/${"2".repeat(64)}.png`;
const report = `https://relay.test/media/${"3".repeat(64)}.pdf`;

/** The Pinned panel over one pin, a message with `tags`. */
async function openPins(tags: string[][], context?: Partial<PanelContext>) {
  const message: EventData = {
    id: pin,
    pubkey: viewer,
    created_at: 100,
    kind: 9,
    tags: [["h", "c"], ...tags],
    content: "Setup steps",
  };
  const list: EventData = {
    id: "4".repeat(64),
    pubkey: relay,
    created_at: 101,
    kind: 30623,
    tags: [
      ["d", "c"],
      ["e", pin],
    ],
    content: "",
  };
  const read = async (filters: readonly ReadFilter[]) =>
    [message, list].filter((event) =>
      filters.some(({ kinds }) => kinds?.includes(event.kind)),
    );
  const none = () => () => {};
  const profiles = new Map();
  const channels = { channels: [] };
  const live = { heads: [] };
  const session = {
    relayAuthor: relay,
    workflowAuthority: relay,
    read,
    readPage: async () => ({ events: [], relayCount: 0 }),
    subscribeLive: none,
    live: { snapshot: () => live, subscribe: none },
    channels: { list: () => channels, subscribeList: none },
    profiles: {
      ensure: async () => {},
      snapshot: () => profiles,
      subscribe: none,
    },
    media: (url: string) => `/api/relay/media?url=${encodeURIComponent(url)}`,
  };
  const state = {
    status: "ready",
    scope: "scope",
    generation: 1,
    origin: "https://relay.test",
    viewer,
    session,
  };
  let panel: Panel | undefined;
  registerPins({
    relay: { subscribe: none, snapshot: () => state },
    panels: { register: (value: Panel) => (panel = value) },
    conversation: {},
    navigation: {},
  } as unknown as Context);
  if (!panel) throw new Error("Pinned panel missing");
  const Pins = panel.component;
  render(
    <Pins
      target="c"
      close={() => {}}
      channelContext={{
        scope: "scope",
        channelId: "c",
        channelName: "general",
        viewer,
        relayUrl: "wss://relay.test",
      }}
      context={{
        channelId: "c",
        canOpen: () => false,
        open: () => false,
        ...context,
      }}
    />,
  );
  return within(await screen.findByRole("list", { name: "Pinned messages" }));
}

it("shows a pinned message's image and opens it in the media viewer", async () => {
  const openMedia = vi.fn(() => true);
  const pins = await openPins(
    [["imeta", `url ${photo}`, "m image/png", "dim 800x400"]],
    { openMedia },
  );
  const image = pins.getByRole("link", { name: "Open image attachment" });
  expect(image.querySelector("img")).toHaveAttribute(
    "src",
    expect.stringContaining(encodeURIComponent(photo)),
  );
  expect(pins.queryByText("1 attachment")).not.toBeInTheDocument();
  fireEvent.click(image);
  expect(openMedia.mock.lastCall?.slice(0, 2)).toMatchObject([
    pin,
    { url: photo },
  ]);
});

it("shows a pinned message's file as its file card", async () => {
  const pins = await openPins([
    ["imeta", `url ${report}`, "m application/pdf", "filename report.pdf"],
  ]);
  expect(pins.getByText("report.pdf")).toBeInTheDocument();
  expect(pins.queryByText("1 attachment")).not.toBeInTheDocument();
});

it("offers the full message once an image loads past the card's height", async () => {
  const pins = await openPins([["imeta", `url ${photo}`, "m image/png"]]);
  const toggle = pins.getByRole("button", {
    name: "Show full message",
    hidden: true,
  });
  expect(toggle).toBeDisabled();
  const body = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  );
  const content = body?.firstElementChild;
  if (!content) throw new Error("Pin body missing");
  Object.defineProperty(body, "scrollHeight", { value: 400 });
  // Only the content resizes: the collapsed body's height is fixed.
  act(() => {
    for (const { nodes, notify } of observers)
      if (nodes.includes(content)) notify();
  });
  expect(toggle).toBeEnabled();
});
