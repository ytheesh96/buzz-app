// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn<() => boolean>(() => false),
  invoke:
    vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import { resetIrohTunnelCache } from "./iroh-tunnel";
import {
  closeMachineConnections,
  machinePushState,
} from "./machine-connection";
import { PUSH_FALLBACK_MS, watchMachines } from "./machine-events";
import {
  addRemoteMachine,
  machineForAgent,
  remoteMachinesSnapshot,
  resetRemoteMachinesCache,
  setAgentMachine,
} from "./remote-machines";

type Message = { id: number; method: string; params?: unknown };

/** A buzz-host socket: answers from `answer`, and pushes what a test sends. */
class Socket {
  static all: Socket[] = [];
  static answer: (method: string) => { result?: unknown; error?: string };

  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: Message[] = [];
  closed = false;

  constructor(readonly url: string) {
    Socket.all.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string) {
    const message = JSON.parse(raw) as Message;
    this.sent.push(message);
    const reply = Socket.answer(message.method);
    queueMicrotask(() =>
      this.onmessage?.({ data: JSON.stringify({ id: message.id, ...reply }) }),
    );
  }
  push(event: string, data: unknown) {
    this.onmessage?.({ data: JSON.stringify({ event, data }) });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
  count(method: string) {
    return this.sent.filter((m) => m.method === method).length;
  }
}

const A = "a".repeat(64);
const B = "b".repeat(64);
const PUSHING = (method: string) =>
  method === "events.subscribe"
    ? { result: { version: 1, topics: ["agents"], heartbeatMs: 30_000 } }
    : method === "auth"
      ? { result: { role: "admin" } }
      : { result: {} };

let visibility: DocumentVisibilityState = "visible";
const setVisibility = (state: DocumentVisibilityState) => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
};

/** Lets sockets open and answer (microtasks), advancing fake time by `ms`. */
const settle = async (ms = 0) => {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
  if (ms) await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
  localStorage.clear();
  resetRemoteMachinesCache();
  resetIrohTunnelCache();
  Socket.all = [];
  Socket.answer = PUSHING;
  vi.stubGlobal("WebSocket", Socket);
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  addRemoteMachine({ id: "box", url: "wss://box.example.org", token: "bha_x" });
});

afterEach(() => {
  closeMachineConnections();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("reads on subscribing, then only on pushed changes for its topics and agent, and never polls a pushing machine", async () => {
  const refresh = vi.fn();
  const stop = watchMachines({ topics: ["attention"], pubkey: A, refresh });
  await settle(200);
  expect(machinePushState("box")).toBe("live");
  expect(Socket.all).toHaveLength(1);
  const socket = Socket.all[0] as Socket;
  expect(socket.count("events.subscribe")).toBe(1);
  expect(refresh).toHaveBeenCalledTimes(1); // the resync of a new subscription

  socket.push("host.changed", { topic: "attention", pubkey: A });
  socket.push("host.changed", { topic: "attention", pubkey: A });
  await settle(200);
  expect(refresh).toHaveBeenCalledTimes(2); // changes that come together read once

  socket.push("host.changed", { topic: "attention", pubkey: B }); // another agent
  socket.push("host.changed", { topic: "timers", pubkey: A }); // another topic
  socket.push("host.ping", { at: 1 });
  await settle(200);
  expect(refresh).toHaveBeenCalledTimes(2);

  // Ten minutes of heartbeats and no changes: no reads, nothing else sent.
  for (let i = 0; i < 20; i++) {
    socket.push("host.ping", { at: i });
    await settle(30_000);
  }
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(socket.sent.map((m) => m.method)).toEqual([
    "auth",
    "events.subscribe",
  ]);

  // The last watcher leaving ends the subscription.
  stop();
  await settle();
  expect(socket.count("events.unsubscribe")).toBe(1);
  expect(machinePushState("box")).toBe("off");
});

it("polls an older buzz-host once a minute while the window is shown, and not while it is hidden", async () => {
  Socket.answer = (method) =>
    method === "events.subscribe"
      ? { error: "Unknown method events.subscribe" }
      : { result: { role: "admin" } };
  const refresh = vi.fn();
  const stop = watchMachines({
    topics: ["agents"],
    refresh,
    fallbackMs: 10_000, // what it polled before: now no faster than a minute
  });
  await settle();
  expect(machinePushState("box")).toBe("unsupported");
  expect(refresh).not.toHaveBeenCalled();
  await settle(PUSH_FALLBACK_MS);
  expect(refresh).toHaveBeenCalledTimes(1);
  await settle(PUSH_FALLBACK_MS);
  expect(refresh).toHaveBeenCalledTimes(2);

  setVisibility("hidden");
  await settle(5 * PUSH_FALLBACK_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
  // Shown again with a poll overdue: one read at once.
  setVisibility("visible");
  await settle();
  expect(refresh).toHaveBeenCalledTimes(3);
  stop();
});

it("a dropped connection is replaced, subscribed again and read in full; a silent one is dropped", async () => {
  const refresh = vi.fn();
  const stop = watchMachines({ topics: ["agents"], refresh });
  await settle(200);
  expect(refresh).toHaveBeenCalledTimes(1);

  (Socket.all[0] as Socket).close(); // buzz-host restarted
  await settle();
  expect(machinePushState("box")).toBe("down");
  await settle(1_000); // the first retry's wait
  await settle(200);
  expect(Socket.all).toHaveLength(2);
  expect((Socket.all[1] as Socket).count("events.subscribe")).toBe(1);
  expect(machinePushState("box")).toBe("live");
  expect(refresh).toHaveBeenCalledTimes(2); // changes missed meanwhile

  // No frame at all (not even the heartbeat) for 2.5 heartbeats: a dead socket.
  await settle(80_000);
  expect((Socket.all[1] as Socket).closed).toBe(true);
  await settle(1_000);
  await settle(200);
  expect(Socket.all).toHaveLength(3);
  expect(refresh).toHaveBeenCalledTimes(3);
  stop();
});

it("reads a change pushed while the window was hidden once it is shown", async () => {
  const refresh = vi.fn();
  const stop = watchMachines({ topics: ["orchestrator"], refresh });
  await settle(200);
  expect(refresh).toHaveBeenCalledTimes(1);
  setVisibility("hidden");
  const socket = Socket.all[0] as Socket;
  socket.push("host.changed", { topic: "orchestrator", pubkey: A });
  socket.push("host.changed", { topic: "orchestrator", pubkey: B });
  await settle(60_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  setVisibility("visible");
  await settle();
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();
});

it("a refused subscription that isn't an older host's is tried again", async () => {
  let refusals = 1;
  Socket.answer = (method) =>
    method === "events.subscribe" && refusals-- > 0
      ? { error: "buzz-host is shutting down" }
      : PUSHING(method);
  const refresh = vi.fn();
  const stop = watchMachines({ topics: ["agents"], refresh });
  await settle(200);
  expect(machinePushState("box")).toBe("down");
  await settle(1_000);
  await settle(200);
  expect(machinePushState("box")).toBe("live");
  expect(refresh).toHaveBeenCalledTimes(1);
  stop();
});

it("a watch for one agent follows it to the machine that runs it, and reads once there", async () => {
  addRemoteMachine({
    id: "other",
    url: "wss://other.example.org",
    token: "bha_y",
  });
  const machines = () => {
    const machine =
      machineForAgent(A) ??
      remoteMachinesSnapshot().find((m) => m.id === "box");
    return machine ? [machine] : [];
  };
  const refresh = vi.fn();
  const stop = watchMachines({
    machines,
    topics: ["timers"],
    pubkey: A,
    refresh,
  });
  await settle(200);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(Socket.all.map((s) => s.url)).toEqual(["wss://box.example.org"]);

  setAgentMachine(A, "other");
  await settle(200);
  const other = Socket.all.find(
    (s) => s.url === "wss://other.example.org",
  ) as Socket;
  expect(other.count("events.subscribe")).toBe(1);
  other.push("host.changed", { topic: "timers", pubkey: A });
  await settle(200);
  expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(3);
  stop();
});
