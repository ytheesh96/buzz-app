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
  screen,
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
/** What each check of an owner's signature waits for, in turn. */
const checks = vi.hoisted(() => ({
  wait: [] as (Promise<void> | undefined)[],
}));
vi.mock("../../features/agents/owner-attestation", async (load) => {
  const real =
    await load<typeof import("../../features/agents/owner-attestation")>();
  const attestedOwner: typeof real.attestedOwner = async (event) => {
    const wait = checks.wait.shift();
    const owner = await real.attestedOwner(event);
    if (wait) await wait;
    return owner;
  };
  return { ...real, attestedOwner };
});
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
// jsdom has no layout: a message is where its `data-top` says, `tall` px high,
// in a window of 768. Its block is higher by what is below the app.
let tall = 300;
let foot = 0;
HTMLElement.prototype.checkVisibility = () => true;
HTMLElement.prototype.getBoundingClientRect = function () {
  const top = Number(this.closest<HTMLElement>("[data-top]")?.dataset.top);
  const block = this.parentElement?.dataset.top !== undefined;
  const high = block ? tall + foot : tall;
  return new DOMRect(0, Number.isNaN(top) ? 0 : top, 600, high);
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
/** The relay can't be asked. */
let broken = false;
/** Profiles are there while the relay is still being asked. */
let early = false;
/** The session has the messages without asking the relay. */
let held = true;
function relayOf() {
  type Filter = { kinds?: number[]; ids?: string[]; "#e"?: string[] };
  const views = (filters: Filter[]) => {
    let last: { status: string; events: Event[] } | undefined;
    let asked = false;
    const refresh = async () => {
      asked = true;
      for (const hear of heard) hear();
    };
    const snapshot = () => {
      const status = broken ? "error" : ready ? "ready" : "loading";
      const found = events.filter((event) =>
        filters.some(
          (filter) =>
            ((held || asked) && filter.ids?.includes(event.id)) ||
            (filter["#e"] && filter.kinds?.includes(event.kind)) ||
            ((ready || early) && event.kind === 0 && filter.kinds?.includes(0)),
        ),
      );
      if (
        last?.status !== status ||
        last.events.length !== found.length ||
        last.events.some((event, at) => event !== found[at])
      )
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
    observe: (filters: Filter[]) => ({
      ...views(filters),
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
/** Megabytes to spare, and what the native side asks for each app. */
let spare = 8000;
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
async function chat(tops: number[], wrap?: "blockquote", code = "") {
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
              <MiniApp code={`<title>App ${at}</title>${code}`} relay={relay} />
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
  broken = false;
  early = false;
  checks.wait = [];
  held = true;
  spare = 8000;
  tall = 300;
  foot = 0;
  events = [...written(Array(6).fill(AGENT)), profile(AGENT, READER) as Event];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "mini_app_available") return null;
    if (command === "mini_app_room") {
      const { without } = args as { without: number[] };
      const stay = [...boxes.keys()].filter((id) => !without.includes(id));
      return spare >= 1000 * (stay.length + 1);
    }
    if (command === "mini_app_run") {
      const { onEvent } = args as {
        onEvent: { onmessage(event: object): void };
      };
      boxes.set(++last, (event) => onEvent.onmessage(event));
      return last;
    }
    if (command === "mini_app_stop") {
      const { id } = args as { id: number };
      const end = boxes.get(id);
      boxes.delete(id);
      end?.({ kind: "ended", why: "stopped" });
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

it("waits for Run in a quote drawn before the box could start", async () => {
  let times = 0;
  instead("mini_app_available", async () => (++times > 1 ? null : "sealing"));
  await chat([100]);
  await pass(1000);
  cleanup();
  // This one is drawn as code first.
  const { button } = await chat([100], "blockquote");
  expect(button(0, "Run")).toBeNull();
  await pass(40_000);
  expect(times).toBe(2);
  expect(button(0, "Run")).toBeVisible();
  expect(runs()).toHaveLength(0);
});

it.each([
  ["waits for Run in a quote", "blockquote", 0],
  ["starts outside one", "div", 1],
] as const)(
  "%s when an edit makes an app small enough to run",
  async (_, Wrap, started) => {
    const { MiniApp } = await import("./MiniApp");
    const { LinkMessageIdContext } = await import(
      "../../features/conversation/LinkLabelContext"
    );
    const relay = relayOf();
    const message = (code: string) => (
      <Wrap data-top={100}>
        <LinkMessageIdContext value="m0">
          <MiniApp code={code} relay={relay} />
        </LinkMessageIdContext>
      </Wrap>
    );
    const { rerender, queryByRole } = render(message("x".repeat(70_000)));
    await pass(1000);
    expect(queryByRole("button", { name: "Run" })).toBeNull();
    rerender(message("<title>Small</title>"));
    await pass(3000);
    expect(runs()).toHaveLength(started);
    if (!started) expect(queryByRole("button", { name: "Run" })).toBeVisible();
  },
);

it.each([
  ["has another owner", () => profile(AGENT, OTHER)],
  ["has no owner", () => ({ ...profile(AGENT, READER), tags: [] })],
])(
  "waits for Run once an agent %s, though the relay can't be asked",
  async (_, now) => {
    const { move, button } = await chat([100, 3000]);
    await pass(1500);
    await draw();
    expect(runs()).toHaveLength(1);
    events = [
      ...written([AGENT, AGENT]),
      { ...now(), id: "newer", created_at: 2 } as Event,
    ];
    broken = true;
    await tellAll();
    await pass(100);
    move([100, 450]);
    await pass(5000);
    expect(runs()).toHaveLength(1);
    expect(button(1, "Run")).toBeVisible();
  },
);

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

it("starts both apps of an agent when the second one's owner check is late", async () => {
  ready = false;
  early = true;
  let answer = () => {};
  const late = new Promise<void>((done) => {
    answer = done;
  });
  // `chat` checks once itself, then each message does.
  checks.wait = [undefined, undefined, late];
  const { button } = await chat([100, 400]);
  await pass(10);
  ready = true;
  await tellAll();
  await pass(10);
  answer();
  await pass(3000);
  await draw(1);
  await pass(3000);
  await draw(2);
  expect(runs()).toHaveLength(2);
  for (const n of [0, 1]) expect(button(n, "Stop")).toBeVisible();
});

it("starts nothing that is scrolled past", async () => {
  const { move } = await chat([3000]);
  for (let top = 2900; top > -500; top -= 150) {
    move([top]);
    await pass(200);
  }
  await pass(3000);
  expect(runs()).toHaveLength(0);
});

it.each([
  ["below", 500],
  ["above", -400],
])(
  "starts a tall app of which less than half is in view, cut off %s",
  async (_, top) => {
    // The list opens at its end, so a page as tall as it can be often stands so.
    tall = 680;
    const { button } = await chat([top]);
    await pass(1500);
    expect(runs()).toHaveLength(1);
    await draw();
    expect(button(0, "Stop")).toBeVisible();
  },
);

it("doesn't start again and again with only its code below it in view", async () => {
  foot = 38;
  const { move } = await chat([100]);
  await settle(1);
  move([-310]);
  for (let time = 0; time < 5; time++) await later(2);
  expect(runs()).toHaveLength(1);
  expect(await running()).toEqual([]);
  // A little of the app itself is enough.
  move([-290]);
  await pass(1500);
  expect(runs()).toHaveLength(2);
});

/** Closes Buzz without a word, and what it saved is there at the next opening. */
const quit = () => {
  const left = localStorage.getItem("buzz.mini-apps.v1") ?? "";
  cleanup();
  vi.clearAllTimers();
  boxes.clear();
  vi.resetModules();
  localStorage.setItem("buzz.mini-apps.v1", left);
  vi.mocked(invoke).mockClear();
};
/** From now on `command` does this instead, until the returned undo. */
const instead = (command: string, act: () => Promise<unknown>) => {
  const answer = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (name, args) =>
    name === command ? act() : answer?.(name, args),
  );
  return () => void (answer && vi.mocked(invoke).mockImplementation(answer));
};
const failLate = () =>
  new Promise((_, fail) => setTimeout(() => fail("too late"), 15_000));

it.each([
  ["failed", failLate],
  ["never answered", () => new Promise(() => {})],
])("waits for Run only until Buzz closes when a start %s", async (_, start) => {
  const undo = instead("mini_app_run", start);
  for (let opening = 0; opening < 2; opening++) {
    const { button } = await chat([100]);
    await pass(60_000);
    expect(runs()).toHaveLength(1);
    expect(button(0, "Run")).toBeVisible();
    quit();
  }
  undo();
  const { button } = await chat([100]);
  await pass(1500);
  await draw();
  expect(runs()).toHaveLength(1);
  expect(button(0, "Stop")).toBeVisible();
});

it("still counts an app that Buzz went down with when a start fails between", async () => {
  for (const fails of [false, true, false]) {
    const undo = fails ? instead("mini_app_run", failLate) : () => {};
    await chat([100]);
    await pass(fails ? 20_000 : 1500);
    expect(runs()).toHaveLength(1);
    quit();
    undo();
  }
  const { button } = await chat([100]);
  await pass(3000);
  expect(runs()).toHaveLength(0);
  expect(button(0, "Run")).toBeVisible();
});

it.each([
  ["runs apps after all", null, 1],
  ["gives up", "sealing", 0],
])(
  "asks once more when the first box didn't start, and %s",
  async (_, second, started) => {
    let times = 0;
    instead("mini_app_available", async () =>
      ++times > 1 ? second : "sealing",
    );
    const { button } = await chat([100]);
    await pass(20_000);
    expect(times).toBe(1);
    expect(button(0, "Run")).toBeNull();
    await pass(120_000);
    expect(times).toBe(2);
    expect(runs()).toHaveLength(started);
  },
);

it("starts the one mostly in view before one that is cut off", async () => {
  await chat([100, 700]);
  await settle(2);
  expect(await running()).toEqual(["m0", "m1"]);
});

it.each(["mini_app_available", "mini_app_room", "mini_app_run"])(
  "offers Run with a reason when %s never answers",
  async (silent) => {
    const answer = vi.mocked(invoke).getMockImplementation();
    let made: ((event: object) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command !== silent) return answer?.(command, args);
      const { onEvent } = (args ?? {}) as {
        onEvent?: { onmessage(event: object): void };
      };
      made = (event) => onEvent?.onmessage(event);
      return new Promise(() => {});
    });
    const { button, at } = await chat([100]);
    await pass(3000);
    expect(button(0, "Run")).toBeNull();
    await pass(22_000);
    expect(button(0, "Run")).toBeVisible();
    expect(at(0)).toHaveTextContent(/didn't start in time/i);
    if (silent !== "mini_app_run") return;
    // Its box comes after all, and nobody waits for it.
    await act(async () => made?.({ kind: "made", id: 77 }));
    expect(invoke).toHaveBeenCalledWith("mini_app_stop", { id: 77 });
  },
);

it("offers Run with a reason when Buzz is wrongly told it is hidden", async () => {
  const hidden = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("hidden");
  const { button, at } = await chat([100]);
  await pass(25_000);
  hidden.mockRestore();
  expect(runs()).toHaveLength(0);
  expect(button(0, "Run")).toBeVisible();
  expect(at(0)).toHaveTextContent(/didn't start in time/i);
  // And it still starts by itself once it can.
  await pass(1500);
  expect(runs()).toHaveLength(1);
});

it("starts an app whose top is scrolled out, without moving what follows", async () => {
  const { move, button } = await chat([-100]);
  await pass(1500);
  expect(runs()).toHaveLength(1);
  const { snapshot } = await import("./runner");
  await act(async () => boxes.get(last)?.({ kind: "height", height: 500 }));
  await pass(2000);
  expect(snapshot().running[0]?.height).toBe(320);
  move([100]);
  await pass(1000);
  expect(snapshot().running[0]?.height).toBe(500);
  expect(button(0, "Stop")).toBeVisible();
});

/** The titles of the apps that run, in the order they started. */
const running = async () => {
  const { snapshot } = await import("./runner");
  return snapshot().running.map(({ home }) => home);
};
/** Lets `apps` start one after another, each until its first picture. */
const settle = async (apps: number) => {
  for (let app = 0; app < apps; app++) {
    await pass(1000);
    await draw();
  }
};
const picture = (row: HTMLElement) => {
  const canvas = row.querySelector<HTMLElement>("canvas:has(+ textarea)");
  if (!canvas) throw new Error("no picture");
  canvas.setPointerCapture = () => {};
  return canvas;
};
const AWAY = -900;
/** Minutes go by in which nothing happens. */
const later = async (minutes: number) => {
  const now = performance.now.bind(performance);
  performance.now = () => now() + minutes * 60_000;
  await pass(1500);
};

it("runs three at once, and a fourth waits while all are in view", async () => {
  const { move, button } = await chat([0, 100, 200, 300]);
  await settle(3);
  await pass(3000);
  // The newest first.
  expect(await running()).toEqual(["m3", "m2", "m1"]);
  expect(button(0, "Run")).toBeVisible();
  expect(button(1, "Stop")).toBeVisible();
  // Pressing Run ends none of those in view either.
  fireEvent.click(button(0, "Run") as HTMLElement);
  await pass(100);
  expect(runs()).toHaveLength(3);
  expect(await running()).toHaveLength(3);
  // Scrolled out, it isn't kept waiting any more.
  move([1200, 100, 200, 300]);
  await pass(400);
  expect(button(0, "Run")).toBeNull();
});

it("ends the app longest out of view, and starts it again", async () => {
  const { move } = await chat([0, 100, 200, 1200, 1200]);
  await settle(3);
  // m1 leaves first, then m0. m2 stays.
  move([0, AWAY, 200, 1200, 1200]);
  await pass(400);
  move([AWAY, AWAY, 200, 1200, 1200]);
  await pass(1000);
  move([AWAY, AWAY, 200, 300, 1200]);
  await pass(1500);
  expect(await running()).toEqual(["m2", "m0", "m3"]);
  await draw();
  move([AWAY, AWAY, 200, 300, 400]);
  await pass(1500);
  expect(await running()).toEqual(["m2", "m3", "m4"]);
  await draw();
  move([AWAY, 300, 200, AWAY, AWAY]);
  await pass(1500);
  expect(await running()).toEqual(["m2", "m4", "m1"]);
});

it("ends a used app last, and only after ten minutes out of view", async () => {
  const { move, at, button } = await chat([0, 100, 200, 1200, 1200, 1200]);
  await settle(3);
  fireEvent.pointerDown(picture(at(0)), { button: 0 });
  move([AWAY, 100, 200, 1200, 1200, 1200]);
  await pass(5000);
  move([AWAY, AWAY, 200, 300, 1200, 1200]);
  await pass(2000);
  // m1 made room, though m0 was longer out of view.
  expect(await running()).toEqual(["m2", "m0", "m3"]);
  await draw();
  move([AWAY, AWAY, 200, 300, 400, 1200]);
  await later(9);
  expect(await running()).toEqual(["m2", "m0", "m3"]);
  expect(button(4, "Run")).toBeVisible();
  await later(1);
  expect(await running()).toEqual(["m2", "m3", "m4"]);
});

it("never ends an app in a window", async () => {
  const { move, button } = await chat([100, 1200, 1200, 1200, 1200]);
  await pass(1500);
  await draw();
  const box = last;
  fireEvent.click(button(0, "More") as HTMLElement);
  await pass(100);
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Open in separate window" }),
  );
  await act(async () => boxes.get(box)?.({ kind: "away" }));
  move([AWAY, 100, 200, 300, 400]);
  await settle(3);
  await later(20);
  expect(await running()).toContain("m0");
  expect(await running()).toHaveLength(3);
});

it("keeps apps apart, in what they say, hear and draw, and as they end", async () => {
  const copied: unknown[][] = [];
  vi.stubGlobal("buzzFrameCopy", (...args: unknown[]) => {
    copied.push(args);
    return true;
  });
  const { move, button, at } = await chat([0, 100, 1200]);
  await settle(2);
  const [second, first] = [last - 1, last];
  const say = (id: number, event: object) =>
    act(async () => hearing.get(id)?.(event));
  const hearing = new Map(boxes);
  const frame = { kind: "frame", w: 640, h: 300, x: 0, y: 0, dw: 640, dh: 300 };
  copied.length = 0;
  await say(first, frame);
  expect(new Set(copied.map(([id]) => id))).toEqual(new Set([first]));
  // What the reader does goes to the app under the hand, and only there.
  vi.mocked(invoke).mockClear();
  fireEvent.pointerDown(picture(at(1)), { button: 0 });
  await pass(0);
  const pressed = vi
    .mocked(invoke)
    .mock.calls.filter(([name]) => name === "mini_app_order")
    .map(([, args]) => args as { id: number; lines: string[] })
    .filter(({ lines }) => lines.some((line) => line.startsWith("button")));
  expect(pressed.map(({ id }) => id)).toEqual([second]);
  // One crashes. The other goes on, and hears nothing of it.
  await say(first, { kind: "ended", why: "crashed" });
  boxes.delete(first);
  expect(await running()).toEqual(["m1"]);
  expect(button(1, "Stop")).toBeVisible();
  // Another takes its place. What the first still says reaches nobody.
  move([1200, 100, 200]);
  await settle(1);
  expect(await running()).toEqual(["m1", "m2"]);
  copied.length = 0;
  await say(first, frame);
  await say(first, { kind: "height", height: 600 });
  await say(first, { kind: "ended", why: "memory" });
  expect(copied).toEqual([]);
  const { snapshot } = await import("./runner");
  expect(snapshot().running.map(({ height }) => height)).toEqual([300, 300]);
  vi.stubGlobal("buzzFrameCopy", () => true);
});

it("runs fewer with less memory, and ends one out of view for the next", async () => {
  spare = 2500;
  const { move, button } = await chat([0, 100, 200]);
  await settle(2);
  await pass(6000);
  expect(await running()).toEqual(["m2", "m1"]);
  expect(button(0, "Run")).toBeVisible();
  // Run says so too, and ends nothing.
  fireEvent.click(button(0, "Run") as HTMLElement);
  await pass(100);
  expect(await running()).toEqual(["m2", "m1"]);
  move([0, 100, 1200]);
  await pass(6000);
  expect(await running()).toEqual(["m1", "m0"]);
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

it("stays off after Stop when its message is edited", async () => {
  const { button } = await chat([100]);
  await pass(1500);
  await draw();
  fireEvent.click(button(0, "Stop") as HTMLElement);
  cleanup();
  const edited = await chat([100, 400], undefined, "<p>More</p>");
  await pass(3000);
  expect(edited.button(0, "Run")).toBeVisible();
  // The other message is another matter.
  expect(await running()).toEqual(["m1"]);
});

it("remembers Stop at once, though the box hasn't ended yet", async () => {
  const { button } = await chat([100]);
  await pass(1500);
  await draw();
  const answer = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) =>
    command === "mini_app_stop"
      ? new Promise(() => {})
      : answer?.(command, args),
  );
  fireEvent.click(button(0, "Stop") as HTMLElement);
  // Buzz ends here.
  const left = localStorage.getItem("buzz.mini-apps.v1") ?? "";
  cleanup();
  vi.resetModules();
  localStorage.setItem("buzz.mini-apps.v1", left);
  const after = await chat([100]);
  await pass(3000);
  expect(runs()).toHaveLength(1);
  expect(after.button(0, "Run")).toBeVisible();
});

it("starts by itself again after Run, though it was edited since Stop", async () => {
  const { button } = await chat([100]);
  await pass(1500);
  await draw();
  fireEvent.click(button(0, "Stop") as HTMLElement);
  cleanup();
  const edited = await chat([100], undefined, "<p>More</p>");
  await pass(1500);
  fireEvent.click(edited.button(0, "Run") as HTMLElement);
  await pass(100);
  expect(runs()).toHaveLength(2);
  await draw();
  cleanup();
  boxes.clear();
  vi.resetModules();
  await chat([100], undefined, "<p>More</p>");
  await pass(1500);
  expect(runs()).toHaveLength(3);
});

it("doesn't start for ever when the list still shows what has gone", async () => {
  events.push({ id: "d", kind: 5, pubkey: pub(OTHER) });
  const { snapshot, subscribe } = await import("./runner");
  const started = new Set<number>();
  subscribe(() => {
    for (const { key } of snapshot().running) started.add(key);
  });
  const { button } = await chat([100]);
  await pass(20_000);
  expect(started.size).toBe(2);
  expect(button(0, "Run")).toBeVisible();
});

it("doesn't start again an app that Buzz went down with twice", async () => {
  /** Opens Buzz, and `after` this long Buzz ends without a word. */
  const open = async (after: number) => {
    const { button } = await chat([100]);
    await pass(1000);
    const started = runs().length;
    if (!started) expect(button(0, "Run")).toBeVisible();
    await pass(after);
    const left = localStorage.getItem("buzz.mini-apps.v1") ?? "";
    cleanup();
    vi.clearAllTimers();
    boxes.clear();
    vi.resetModules();
    localStorage.setItem("buzz.mini-apps.v1", left);
    vi.mocked(invoke).mockClear();
    return started;
  };
  // Once may be a reader who closed Buzz. Then it ran well, which clears that.
  for (const after of [500, 6000, 500, 500]) expect(await open(after)).toBe(1);
  expect(await open(6000)).toBe(0);
  expect(await open(6000)).toBe(0);
});

it.each(["scrolled away", "in another channel"])(
  "ends an app nobody used two minutes after it was last seen, %s",
  async (where) => {
    const { move, at } = await chat([0, 100, 200]);
    await settle(3);
    fireEvent.pointerDown(picture(at(2)), { button: 0 });
    if (where === "scrolled away") move([AWAY, 100, AWAY]);
    else cleanup();
    await later(1.9);
    expect(await running()).toHaveLength(3);
    await later(0.1);
    // The one in view stays, and so does the one that was used.
    const stay = where === "scrolled away" ? ["m2", "m1"] : ["m2"];
    expect(await running()).toEqual(stay);
    if (where === "scrolled away") move([0, 100, 200]);
    else await chat([0, 100, 200]);
    await settle(where === "scrolled away" ? 1 : 2);
    expect([...(await running())].sort()).toEqual(["m0", "m1", "m2"]);
  },
);

it("offers Run when memory is low, and starts once there is some", async () => {
  spare = 500;
  const { button } = await chat([100]);
  await pass(2000);
  expect(runs()).toHaveLength(0);
  expect(button(0, "Run")).toBeVisible();
  spare = 8000;
  await pass(6000);
  expect(runs()).toHaveLength(1);
});

it("keeps the height an app had, though its page first says another", async () => {
  await chat([100]);
  await pass(1500);
  await draw();
  await pass(5000);
  cleanup();
  vi.resetModules();
  await chat([100]);
  await pass(1500);
  const { snapshot } = await import("./runner");
  for (const height of [200, 300]) {
    expect(snapshot().running[0]?.height).toBe(300);
    await act(async () => boxes.get(last)?.({ kind: "height", height }));
    await pass(300);
  }
  expect(snapshot().running[0]?.height).toBe(300);
});
