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
  machineConnection,
} from "./machine-connection";
import { listRemoteDirectory } from "./remote-fs";
import {
  addRemoteMachine,
  refreshRemoteMachine,
  remoteMachineStatusesSnapshot,
  removeRemoteMachine,
  resetRemoteMachinesCache,
  updateRemoteMachine,
} from "./remote-machines";

type Message = { id: number; method: string; params?: { token?: string } };

class Socket {
  static all: Socket[] = [];
  /** The answer to a request; undefined leaves it waiting. */
  static answer: (socket: Socket, method: string) => unknown;
  static reachable: (url: string) => boolean;

  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: Message[] = [];
  closed = false;

  constructor(readonly url: string) {
    Socket.all.push(this);
    queueMicrotask(() =>
      Socket.reachable(url) ? this.onopen?.() : this.close(),
    );
  }
  send(raw: string) {
    const message = JSON.parse(raw) as Message;
    this.sent.push(message);
    const result = Socket.answer(this, message.method);
    if (result !== undefined) this.reply(message.id, result);
  }
  reply(id: number, result: unknown) {
    this.onmessage?.({ data: JSON.stringify({ id, result }) });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
  get methods() {
    return this.sent.map(({ method }) => method);
  }
}

const ANSWERS: Record<string, unknown> = {
  auth: { role: "admin" },
  hello: { role: "admin", host: "box" },
  list: { agents: [] },
  "fs.list": { path: "/home/dev", entries: [] },
};
const WSS = "wss://box.example.org/_buzz-host";
const IROH = "ws://127.0.0.1:41234/t/secret/box";

const addBox = () =>
  addRemoteMachine({ id: "box", url: WSS, token: "bha_box" });

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
  resetIrohTunnelCache();
  tauri.isTauri.mockReturnValue(false);
  Socket.all = [];
  Socket.reachable = () => true;
  Socket.answer = (_socket, method) => ANSWERS[method];
  vi.stubGlobal("WebSocket", Socket);
});

afterEach(() => {
  closeMachineConnections();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("carries a machine's status check, files and agent calls on one connection, with its own token only", async () => {
  const box = addBox();
  const guest = addRemoteMachine({
    id: "guest",
    url: "wss://guest.example.org",
    token: "bhg_guest",
  });
  await Promise.all([
    refreshRemoteMachine("box"),
    listRemoteDirectory(box),
    machineConnection(box).call("list"),
    refreshRemoteMachine("guest"),
    listRemoteDirectory(guest),
  ]);
  expect(Socket.all.map(({ url }) => url)).toEqual([WSS, guest.url]);
  expect(
    Socket.all.map(({ sent }) =>
      sent.filter(({ method }) => method === "auth").map((m) => m.params),
    ),
  ).toEqual([[{ token: "bha_box" }], [{ token: "bhg_guest" }]]);
});

it("closes the connection when the machine's access changes or it is removed", async () => {
  const box = addBox();
  await listRemoteDirectory(box);
  const renewed = updateRemoteMachine("box", { token: "bha_new" });
  expect(Socket.all[0]?.closed).toBe(true);
  await listRemoteDirectory(renewed ?? box);
  expect(Socket.all[1]?.sent[0]?.params).toEqual({ token: "bha_new" });
  removeRemoteMachine("box");
  expect(Socket.all[1]?.closed).toBe(true);
});

it("replaces a connection that died without closing", async () => {
  vi.useFakeTimers();
  const box = addBox();
  await listRemoteDirectory(box);
  const [first] = Socket.all;
  Socket.answer = (socket, method) =>
    socket === first ? undefined : ANSWERS[method];
  const listing = listRemoteDirectory(box);
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(listing).resolves.toMatchObject({ path: "/home/dev" });
  expect(first?.closed).toBe(true);
  expect(Socket.all).toHaveLength(2);
});

it("keeps other requests going when one is slow", async () => {
  vi.useFakeTimers();
  const box = addBox();
  Socket.answer = (_socket, method) =>
    method === "provision" || method === "fs.list"
      ? undefined
      : ANSWERS[method];
  const provision = machineConnection(box).call("provision");
  const listing = expect(listRemoteDirectory(box)).rejects.toThrow(
    "did not answer fs.list in time",
  );
  await vi.advanceTimersByTimeAsync(30_000);
  await listing;
  const [socket] = Socket.all;
  const asked = socket?.sent.find(({ method }) => method === "provision");
  socket?.reply(asked?.id ?? 0, { pubkey: "aa" });
  await expect(provision).resolves.toEqual({ pubkey: "aa" });
  expect(Socket.all).toHaveLength(1);
});

it("goes back to Iroh at the next status check, and finishes what wss was doing", async () => {
  tauri.isTauri.mockReturnValue(true);
  tauri.invoke.mockImplementation(async (cmd) =>
    cmd === "iroh_tunnel_available"
      ? true
      : cmd === "iroh_tunnel_endpoint"
        ? IROH
        : undefined,
  );
  let irohUp = false;
  Socket.reachable = (url) => url !== IROH || irohUp;
  Socket.answer = (_socket, method) =>
    method === "provision" ? undefined : ANSWERS[method];
  const box = addRemoteMachine({
    id: "box",
    token: "bha_box",
    routes: [
      { type: "iroh", nodeId: "node", endpointAddr: "addr" },
      { type: "wss", url: WSS },
    ],
  });
  await refreshRemoteMachine("box");
  expect(remoteMachineStatusesSnapshot().box?.activeRoute).toBe("wss");
  const wss = Socket.all.at(-1);
  const provision = machineConnection(box).call("provision");
  await vi.waitFor(() => expect(wss?.methods).toContain("provision"));

  // Still down: the open route stays.
  await refreshRemoteMachine("box");
  expect(remoteMachineStatusesSnapshot().box).toMatchObject({
    state: "online",
    activeRoute: "wss",
  });

  irohUp = true;
  await refreshRemoteMachine("box");
  expect(remoteMachineStatusesSnapshot().box?.activeRoute).toBe("iroh");
  expect(wss?.closed).toBe(false);
  wss?.reply(wss.sent.find((m) => m.method === "provision")?.id ?? 0, "done");
  await expect(provision).resolves.toBe("done");
  expect(wss?.closed).toBe(true);
});
