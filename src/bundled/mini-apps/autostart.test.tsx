// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { invoke } from "@tauri-apps/api/core";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { bytesToHex } from "nostr-tools/utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RelayData } from "../../features/relay/service";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
  Channel: class {
    constructor(public onmessage: (event: unknown) => void) {}
  },
}));
class Watcher {
  observe() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", Watcher);
vi.stubGlobal(
  "ImageData",
  class {
    data = new Uint8ClampedArray(4);
  },
);
vi.stubGlobal("buzzFrameCopy", () => true);
vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
HTMLCanvasElement.prototype.toBlob = () => {};
// jsdom has no layout: a message is where its `data-top` says, 300 px high, in
// a window of 768.
HTMLElement.prototype.checkVisibility = () => true;
HTMLElement.prototype.getBoundingClientRect = function () {
  const top = Number(this.closest<HTMLElement>("[data-top]")?.dataset.top);
  return new DOMRect(0, Number.isNaN(top) ? 0 : top, 600, 300);
};

const key = (byte: number) => new Uint8Array(32).fill(byte);
const pub = (secret: Uint8Array) => bytesToHex(schnorr.getPublicKey(secret));
const READER = key(1);
const OTHER = key(2);
const AGENT = pub(key(3));
/** An agent's profile, with `by`'s signature that `owner` owns it. */
const profile = (pubkey: string, by: Uint8Array, owner = pub(by)) => ({
  id: `profile-${pubkey}`,
  kind: 0,
  pubkey,
  created_at: 1,
  content: "{}",
  tags: [
    [
      "auth",
      owner,
      "",
      bytesToHex(
        schnorr.sign(
          sha256(new TextEncoder().encode(`nostr:agent-auth:${pubkey}:`)),
          by,
        ),
      ),
    ],
  ],
});

type Event = { id: string; kind: number; pubkey: string };
let events: Event[] = [];
/** Profiles arrive when this is called. */
let heard = new Set<() => void>();
const tellAll = () =>
  act(async () => {
    for (const hear of heard) hear();
  });
let ready = true;
/** The session has the messages without asking the relay. */
let held = true;
function relayOf() {
  const views = (filter: { kinds?: number[]; ids?: string[] }) => {
    let last: { status: string; events: Event[] } | undefined;
    let asked = false;
    const refresh = async () => {
      asked = true;
      for (const hear of heard) hear();
    };
    const snapshot = () => {
      const status = ready ? "ready" : "loading";
      const found = events.filter(
        (event) =>
          ((held || asked) && filter.ids?.includes(event.id)) ||
          (ready && event.kind === 0 && filter.kinds?.includes(0)),
      );
      if (last?.status !== status || last.events.length !== found.length)
        last = { status, events: found };
      return last;
    };
    return { snapshot, refresh };
  };
  const listen = (hear: () => void) => {
    heard.add(hear);
    return () => void heard.delete(hear);
  };
  const profiles = new Map([[AGENT, { name: "Scout", isAgent: true }]]);
  const choices = { identities: [] };
  const session = {
    viewer: pub(READER),
    profiles: { snapshot: () => profiles, subscribe: listen },
    names: { resolve: (_: string, name: string) => name },
    media: () => undefined,
    agentChoices: { snapshot: () => choices, subscribe: listen },
    observe: ([filter]: [object]) => ({
      ...views(filter),
      subscribe: listen,
      dispose() {},
    }),
  };
  const shot = { session };
  return {
    snapshot: () => shot,
    subscribe: () => () => {},
  } as unknown as RelayData;
}

const boxes = new Map<number, (event: object) => void>();
let last = 0;
let spare = true;
const runs = () =>
  vi.mocked(invoke).mock.calls.filter(([name]) => name === "mini_app_run");
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** What app `id` draws first. */
const draw = async (id = last) => {
  const say = (event: object) => act(async () => boxes.get(id)?.(event));
  await say({ kind: "height", height: 300 });
  await pass(500);
  await say({ kind: "frame", w: 640, h: 300, x: 0, y: 0, dw: 640, dh: 300 });
};

/** Messages m0, m1, … at these places, each with an app of its own. */
async function chat(tops: number[], wrap?: "blockquote") {
  const { MiniApp } = await import("./MiniApp");
  const { LinkMessageIdContext } = await import(
    "../../features/conversation/LinkLabelContext"
  );
  // Signatures are checked outside the fake clock. Once checked, the answer is
  // there at once.
  const { attestedOwner } = await import(
    "../../features/agents/owner-attestation"
  );
  type Owned = Parameters<typeof attestedOwner>[0];
  for (const event of events)
    if (event.kind === 0) await attestedOwner(event as unknown as Owned);
  const relay = relayOf();
  const Wrap = wrap ?? "div";
  const view = render(
    <>
      <textarea aria-label="Message" />
      {tops
        .map((top, at) => ({ top, at, id: `m${at}` }))
        .map(({ top, at, id }) => (
          <Wrap key={id} data-top={top} data-testid={id}>
            <LinkMessageIdContext value={id}>
              <MiniApp code={`<title>App ${at}</title>`} relay={relay} />
            </LinkMessageIdContext>
          </Wrap>
        ))}
    </>,
  );
  await pass(0);
  const at = (n: number) => view.getByTestId(`m${n}`);
  return {
    move: (tops: number[]) =>
      tops.forEach((top, n) => {
        at(n).dataset.top = String(top);
      }),
    button: (n: number, name: string) =>
      within(at(n)).queryByRole("button", { name }),
    at,
    message: view.getByLabelText("Message"),
  };
}
const written = (pubkeys: string[]) =>
  pubkeys.map((pubkey, at) => ({ id: `m${at}`, kind: 9, pubkey }));

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  vi.useFakeTimers();
  boxes.clear();
  heard = new Set();
  ready = true;
  held = true;
  spare = true;
  events = [...written([AGENT, AGENT, AGENT]), profile(AGENT, READER) as Event];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "mini_app_available") return null;
    if (command === "mini_app_room") return spare;
    if (command === "mini_app_run") {
      const { onEvent } = args as {
        onEvent: { onmessage(event: object): void };
      };
      boxes.set(++last, (event) => onEvent.onmessage(event));
      return last;
    }
    if (command === "mini_app_stop") {
      const { id } = args as { id: number };
      boxes.get(id)?.({ kind: "ended", why: "stopped" });
    }
    return undefined;
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it.each([
  ["in this session", true],
  ["from before a restart", false],
])(
  "starts an own agent's app %s, and leaves the keyboard alone",
  async (_, here) => {
    held = here;
    const { button, message } = await chat([100]);
    message.focus();
    await pass(1500);
    expect(runs()).toHaveLength(1);
    await draw();
    expect(button(0, "Stop")).toBeVisible();
    expect(message).toHaveFocus();
  },
);

it("waits for Run when anyone else wrote it, whatever their profile says", async () => {
  for (const [author, evidence] of [
    // A person, someone else's agent, one that names the reader as its owner
    // without the reader's signature, and nobody knows whom.
    [pub(OTHER), []],
    [AGENT, [profile(AGENT, OTHER)]],
    [AGENT, [profile(AGENT, OTHER, pub(READER))]],
    [undefined, [profile(AGENT, READER)]],
  ] as const) {
    vi.resetModules();
    events = [
      ...(author ? written([author]) : []),
      ...(evidence as unknown as Event[]),
    ];
    const { button } = await chat([100]);
    await pass(3000);
    expect(runs()).toHaveLength(0);
    expect(button(0, "Run")).toBeVisible();
    cleanup();
  }
});

it("waits for Run in a quote of someone else's app", async () => {
  const { button } = await chat([100], "blockquote");
  await pass(3000);
  expect(runs()).toHaveLength(0);
  expect(button(0, "Run")).toBeVisible();
});

it("offers Run until the owner is verified, then starts", async () => {
  ready = false;
  const { button } = await chat([100]);
  await pass(3000);
  expect(button(0, "Run")).toBeVisible();
  expect(runs()).toHaveLength(0);
  ready = true;
  await tellAll();
  await pass(1500);
  expect(runs()).toHaveLength(1);
});

it("starts nothing that is scrolled past", async () => {
  const { move } = await chat([3000]);
  for (let top = 2900; top > -400; top -= 150) {
    move([top]);
    await pass(200);
  }
  await pass(3000);
  expect(runs()).toHaveLength(0);
});

it("starts an app whose top is scrolled out, without moving what follows", async () => {
  const { move, button } = await chat([-100]);
  await pass(1500);
  expect(runs()).toHaveLength(1);
  const { snapshot } = await import("./runner");
  await act(async () => boxes.get(last)?.({ kind: "height", height: 500 }));
  await pass(2000);
  expect(snapshot().running?.height).toBe(320);
  move([100]);
  await pass(1000);
  expect(snapshot().running?.height).toBe(500);
  expect(button(0, "Stop")).toBeVisible();
});

it("ends only an unused app that is out of view, and starts it again", async () => {
  const { move, button } = await chat([400, 800]);
  await pass(1500);
  await draw();
  // Both in view: the first stays.
  move([0, 400]);
  await pass(3000);
  expect(runs()).toHaveLength(1);
  expect(button(1, "Run")).toBeVisible();
  move([-900, 400]);
  await pass(2000);
  expect(runs()).toHaveLength(2);
  await draw();
  move([400, 900]);
  await pass(2000);
  expect(runs()).toHaveLength(3);
  expect(runs()[2]?.[1]).toHaveProperty(
    "html",
    expect.stringContaining("App 0"),
  );
});

it("keeps an app that was used, or is in a window, and offers Run", async () => {
  for (const use of ["click", "window"]) {
    vi.resetModules();
    localStorage.clear();
    vi.mocked(invoke).mockClear();
    const { move, button, at } = await chat([400, 1200]);
    await pass(1500);
    await draw();
    if (use === "click") {
      const canvas = at(0).querySelector<HTMLElement>("canvas:has(+ textarea)");
      if (!canvas) throw new Error("no picture");
      canvas.setPointerCapture = () => {};
      fireEvent.pointerDown(canvas, { button: 0 });
    } else {
      fireEvent.click(button(0, "Open in a window") as HTMLElement);
      await act(async () => boxes.get(last)?.({ kind: "away" }));
    }
    move([-900, 400]);
    await pass(3000);
    expect(runs()).toHaveLength(1);
    // Run is still the reader's to press.
    fireEvent.click(button(1, "Run") as HTMLElement);
    await pass(0);
    expect(runs()).toHaveLength(2);
    cleanup();
  }
});

it("stays off after Stop, a closed window or a crash, also after a reload", async () => {
  for (const end of ["stop", "window", "crash"]) {
    vi.resetModules();
    localStorage.clear();
    vi.mocked(invoke).mockClear();
    let { button } = await chat([100]);
    await pass(1500);
    await draw();
    if (end === "stop") fireEvent.click(button(0, "Stop") as HTMLElement);
    if (end === "window")
      await act(async () => boxes.get(last)?.({ kind: "away" }));
    if (end !== "stop")
      await act(async () =>
        boxes.get(last)?.({
          kind: "ended",
          why: end === "crash" ? "crashed" : "stopped",
        }),
      );
    await pass(3000);
    expect(button(0, "Run")).toBeVisible();
    cleanup();
    vi.resetModules();
    ({ button } = await chat([100]));
    await pass(3000);
    expect(runs()).toHaveLength(1);
    fireEvent.click(button(0, "Run") as HTMLElement);
    await pass(0);
    expect(runs()).toHaveLength(2);
    cleanup();
  }
});

it("offers Run when memory is low, and starts once there is some", async () => {
  spare = false;
  const { button } = await chat([100]);
  await pass(2000);
  expect(runs()).toHaveLength(0);
  expect(button(0, "Run")).toBeVisible();
  spare = true;
  await pass(6000);
  expect(runs()).toHaveLength(1);
});

it("keeps the height an app had, though its page first says another", async () => {
  await chat([100]);
  await pass(1500);
  await draw();
  cleanup();
  vi.resetModules();
  await chat([100]);
  await pass(1500);
  const { snapshot } = await import("./runner");
  for (const height of [200, 300]) {
    expect(snapshot().running?.height).toBe(300);
    await act(async () => boxes.get(last)?.({ kind: "height", height }));
    await pass(300);
  }
  expect(snapshot().running?.height).toBe(300);
});
