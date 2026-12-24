// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMock = vi.hoisted(() => ({
  isTauri: vi.fn<() => boolean>(() => false),
  invoke:
    vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: tauriMock.isTauri,
  invoke: tauriMock.invoke,
}));

import { resetIrohTunnelCache } from "./iroh-tunnel";
import { closeMachineConnections } from "./machine-connection";
import {
  ACTIVE_MACHINE_KEY,
  DISCOVERY_FRESHNESS_MS,
  LEGACY_TOKEN_KEY,
  LEGACY_URL_KEY,
  REMOTE_AGENT_HOSTS_KEY,
  REMOTE_MACHINES_KEY,
  activeMachineIdSnapshot,
  acceptMachineStatusSigner,
  addRemoteMachine,
  agentHostMapSnapshot,
  deriveMachineName,
  formatPlatformLabel,
  isInsecureDowngrade,
  machineForAgent,
  machineHasBoundSigners,
  mergeAgentMachines,
  mergeDiscoveredMachine,
  parseMachineInput,
  preferredRoute,
  primaryWssUrl,
  probeRemoteMachine,
  refreshRemoteMachine,
  remoteMachineNameForAgent,
  remoteMachineStatusesSnapshot,
  remoteMachinesSnapshot,
  removeRemoteMachine,
  resetRemoteMachinesCache,
  selectActiveMachine,
  setAgentMachine,
  sweepStaleDiscoveredMachines,
  updateDiscoveredMachineStatus,
  updateRemoteMachine,
  upsertDiscoveredMachine,
} from "./remote-machines";

function b64url(value: unknown): string {
  return btoa(JSON.stringify(value))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

class FakeWebSocket {
  static handler: (
    ws: FakeWebSocket,
    msg: { id: number; method: string; params?: Record<string, unknown> },
  ) => void = () => {};
  static openImmediately = true;
  static instances: FakeWebSocket[] = [];

  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  sent: Array<{
    id: number;
    method: string;
    params?: Record<string, unknown>;
  }> = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    if (FakeWebSocket.openImmediately) {
      queueMicrotask(() => {
        if (!this.closed) this.onopen?.();
      });
    }
  }

  send(raw: string) {
    const parsed = JSON.parse(raw) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
    };
    this.sent.push(parsed);
    FakeWebSocket.handler(this, parsed);
  }

  reply(id: number, result: unknown) {
    this.onmessage?.({ data: JSON.stringify({ id, result }) });
  }

  fail(id: number, error: string) {
    this.onmessage?.({ data: JSON.stringify({ id, error }) });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
  resetIrohTunnelCache();
  tauriMock.isTauri.mockReset();
  tauriMock.isTauri.mockReturnValue(false);
  tauriMock.invoke.mockReset();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  FakeWebSocket.instances = [];
  FakeWebSocket.openImmediately = true;
  FakeWebSocket.handler = () => {};
});

afterEach(() => {
  closeMachineConnections();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetRemoteMachinesCache();
  resetIrohTunnelCache();
});

describe("remote-machines", () => {
  it("parses wss:// URLs and 1-paste pairing links while rejecting insecure schemes", () => {
    expect(
      parseMachineInput("wss://host.example.org/_buzz-host#token=bha_abc123"),
    ).toEqual({
      url: "wss://host.example.org/_buzz-host",
      token: "bha_abc123",
    });
    expect(parseMachineInput("wss://box.example.org:8447")).toEqual({
      url: "wss://box.example.org:8447",
      token: undefined,
    });
    expect(parseMachineInput("http://box.example.org").error).toMatch(
      /wss:\/\//,
    );
    expect(parseMachineInput("   ").error).toMatch(
      /Enter a pairing link or machine address/,
    );
  });

  it("accepts plaintext ws:// only for this computer's loopback, saved as 127.0.0.1", () => {
    expect(parseMachineInput("ws://127.0.0.1:8467#token=bha_abc123")).toEqual({
      url: "ws://127.0.0.1:8467",
      token: "bha_abc123",
    });
    expect(parseMachineInput("ws://localhost:8467/_buzz-host")).toEqual({
      url: "ws://127.0.0.1:8467/_buzz-host",
      token: undefined,
    });
    expect(parseMachineInput("ws://[::1]:9000/")).toEqual({
      url: "ws://127.0.0.1:9000",
      token: undefined,
    });
    for (const insecure of [
      "ws://box.example.org:8467",
      "ws://192.168.1.20:8467",
      "ws://127.0.0.1",
      "ws://user:pw@127.0.0.1:8467",
      "ws://localhost.example.org:8467",
    ])
      expect(parseMachineInput(insecure).error, insecure).toMatch(
        /wss:\/\/ for other computers/,
      );
    expect(deriveMachineName("ws://127.0.0.1:8467")).toBe("This computer");
  });

  it("never silently downgrades a wss:// machine to ws://", () => {
    const machine = addRemoteMachine({
      name: "Box",
      url: "wss://box.example.org/_buzz-host",
      token: "bha_secret",
    });
    expect(isInsecureDowngrade("wss://a.example", "ws://127.0.0.1:1")).toBe(
      true,
    );
    expect(isInsecureDowngrade("ws://127.0.0.1:1", "wss://a.example")).toBe(
      false,
    );
    expect(isInsecureDowngrade("", "ws://127.0.0.1:1")).toBe(false);
    expect(() =>
      updateRemoteMachine(machine.id, { url: "ws://127.0.0.1:8467" }),
    ).toThrow(/paired over wss:\/\//);
    expect(() =>
      updateRemoteMachine(machine.id, {
        routes: [{ type: "wss", url: "ws://127.0.0.1:8467" }],
      }),
    ).toThrow(/paired over wss:\/\//);
    expect(remoteMachinesSnapshot()[0]?.url).toBe(
      "wss://box.example.org/_buzz-host",
    );
    // A loopback machine can still move to wss://.
    const local = addRemoteMachine({
      url: "ws://127.0.0.1:8467",
      token: "bha_x",
    });
    expect(local.name).toBe("This computer");
    expect(
      updateRemoteMachine(local.id, { url: "wss://box.example.org/x" })?.url,
    ).toBe("wss://box.example.org/x");
  });

  it("drops discovered ws:// routes: they name the other machine's loopback", () => {
    const merged = mergeDiscoveredMachine({
      machineId: "11111111-2222-4333-8444-555555555555",
      name: "Remote",
      routes: [
        { type: "wss", url: "ws://127.0.0.1:8467" },
        { type: "iroh", nodeId: "node-1" },
      ],
      publicGuestUrl: "ws://127.0.0.1:8467",
    });
    expect(merged?.routes).toEqual([{ type: "iroh", nodeId: "node-1" }]);
    expect(merged?.url).toBe("");
  });

  it("keeps capabilities a discovery status doesn't name (gatewayDevices from hello)", () => {
    const machineId = "11111111-2222-4333-8444-666666666666";
    const first = mergeDiscoveredMachine({
      machineId,
      name: "Remote",
      routes: [{ type: "iroh", nodeId: "node-2" }],
      capabilities: { desktop: true, docker: false },
    });
    // What hello reports (the probe path replaces the whole set).
    updateRemoteMachine(first?.id ?? "", {
      capabilities: { desktop: true, fs: true, gatewayDevices: true },
    });
    // The next status, from a host that announces only desktop/docker.
    const merged = mergeDiscoveredMachine({
      machineId,
      name: "Remote",
      routes: [{ type: "iroh", nodeId: "node-2" }],
      capabilities: { desktop: false, docker: true },
    });
    expect(merged?.capabilities).toEqual({
      desktop: false,
      docker: true,
      fs: true,
      gatewayDevices: true,
    });
  });

  it("derives readable machine names and platform labels", () => {
    expect(deriveMachineName("wss://mac-mini.example.org/_buzz-host")).toBe(
      "Mac Mini",
    );
    expect(formatPlatformLabel("darwin")).toBe("macOS");
    expect(formatPlatformLabel("linux")).toBe("Linux");
    expect(formatPlatformLabel(undefined)).toBe("");
  });

  it("auto-migrates legacy single-URL storage into the multi-route machines list", () => {
    localStorage.setItem(LEGACY_URL_KEY, "wss://box.example.org:8447");
    localStorage.setItem(LEGACY_TOKEN_KEY, "bha_legacy");
    resetRemoteMachinesCache();

    const machines = remoteMachinesSnapshot();
    expect(machines).toHaveLength(1);
    expect(machines[0]).toMatchObject({
      id: "default",
      name: "Box",
      url: "wss://box.example.org:8447",
      token: "bha_legacy",
      source: "manual",
      routes: [{ type: "wss", url: "wss://box.example.org:8447" }],
    });
    expect(localStorage.getItem(REMOTE_MACHINES_KEY)).not.toBeNull();
  });

  it("supports multi-route selection preferring iroh only when available", () => {
    const machine = addRemoteMachine({
      name: "Studio Mac",
      routes: [
        { type: "iroh", nodeId: "node1234567890", endpointAddr: "addr-1" },
        { type: "wss", url: "wss://studio.example.org/_buzz-host" },
      ],
      token: "bha_token",
    });
    expect(primaryWssUrl(machine)).toBe("wss://studio.example.org/_buzz-host");
    expect(preferredRoute(machine, { irohAvailable: false })).toEqual({
      type: "wss",
      url: "wss://studio.example.org/_buzz-host",
    });
    expect(preferredRoute(machine, { irohAvailable: true })).toEqual({
      type: "iroh",
      nodeId: "node1234567890",
      endpointAddr: "addr-1",
    });
  });

  it("tracks active machine selection and keeps legacy keys mirrored for single-host compatibility", () => {
    const linux = addRemoteMachine({
      name: "Linux Box",
      url: "wss://linux.example.org:8447",
      token: "bha_linux",
    });
    const mac = addRemoteMachine({
      name: "Mac Mini",
      url: "wss://mac.example.org/_buzz-host",
      token: "bha_mac",
    });
    expect(activeMachineIdSnapshot()).toBe(linux.id);
    expect(localStorage.getItem(LEGACY_URL_KEY)).toBe(
      "wss://linux.example.org:8447",
    );

    selectActiveMachine(mac.id);
    expect(activeMachineIdSnapshot()).toBe(mac.id);
    expect(localStorage.getItem(ACTIVE_MACHINE_KEY)).toBe(mac.id);
    expect(localStorage.getItem(LEGACY_URL_KEY)).toBe(
      "wss://mac.example.org/_buzz-host",
    );
    expect(localStorage.getItem(LEGACY_TOKEN_KEY)).toBe("bha_mac");

    removeRemoteMachine(mac.id);
    expect(activeMachineIdSnapshot()).toBe(linux.id);
    expect(localStorage.getItem(LEGACY_URL_KEY)).toBe(
      "wss://linux.example.org:8447",
    );
  });

  it("merges discovered machines without overwriting manual name or token", () => {
    const manual = addRemoteMachine({
      id: "studio",
      name: "My Custom Studio",
      url: "wss://studio.example.org/_buzz-host",
      token: "bha_secret",
    });
    const updated = upsertDiscoveredMachine({
      id: manual.id,
      name: "Auto Name",
      platform: "darwin",
      capabilities: { desktop: false, docker: true },
      routes: [
        { type: "iroh", nodeId: "node999" },
        { type: "wss", url: "wss://studio.example.org/_buzz-host" },
      ],
    });
    expect(updated.name).toBe("My Custom Studio");
    expect(updated.token).toBe("bha_secret");
    expect(updated.platform).toBe("darwin");
    // A status alone never adds a route to a card that holds a token.
    expect(updated.routes).toEqual([
      { type: "wss", url: "wss://studio.example.org/_buzz-host" },
    ]);
  });

  it("maps agents to machines and cleans up mappings when a machine is removed", () => {
    const box = addRemoteMachine({
      name: "Linux Box",
      url: "wss://linux.example.org:8447",
    });
    setAgentMachine("AABB", box.id);
    expect(machineForAgent("aabb")?.id).toBe(box.id);
    expect(remoteMachineNameForAgent("aabb")).toBe("Linux Box");

    mergeAgentMachines(box.id, ["ccdd", "eeff"], Date.now() + 60_000);
    expect(agentHostMapSnapshot()).toEqual({ ccdd: box.id, eeff: box.id });

    removeRemoteMachine(box.id);
    expect(agentHostMapSnapshot()).toEqual({});
  });

  it("keeps a new agent on its machine, and hears the status that agent signs", () => {
    const [machineKey, agent] = ["1".repeat(64), "2".repeat(64)];
    const box = addRemoteMachine({
      name: "This computer",
      url: "ws://127.0.0.1:8467",
      token: "bha_admin",
      machineId: "box",
      role: "admin",
    });
    updateRemoteMachine(box.id, {
      reported: { machineId: "box", machinePubkey: machineKey, keys: [] },
    });
    expect(acceptMachineStatusSigner("box", agent)).toBe(false);
    const before = Date.now() - 5000;
    setAgentMachine(agent, box.id);
    // Its first agent signs for the machine from now on.
    expect(acceptMachineStatusSigner("box", agent)).toBe(true);
    // The relay still hands out the status from before, however much later.
    const clock = vi.spyOn(Date, "now").mockReturnValue(before + 600_000);
    mergeAgentMachines(box.id, [], before);
    expect(machineForAgent(agent)?.id).toBe(box.id);
    mergeAgentMachines(box.id, []);
    expect(machineForAgent(agent)).toBeUndefined();
    clock.mockRestore();
  });

  it("keeps an agent on the machine that lists it unless an admin machine claims it from a guest one", () => {
    const mine = addRemoteMachine({
      id: "mine",
      url: "wss://mine.example.org",
      token: "bha_admin",
      role: "admin",
    });
    const other = addRemoteMachine({
      id: "other",
      url: "wss://other.example.org",
      token: "bha_admin2",
      role: "admin",
    });
    const friend = addRemoteMachine({
      id: "friend",
      url: "wss://friend.example.org",
      token: "bha_guest",
      role: "guest",
    });

    mergeAgentMachines(mine.id, ["aa11", "bb22"]);
    // A guest machine listing my agents doesn't take them.
    mergeAgentMachines(friend.id, ["aa11", "ff00"]);
    // Neither does another admin machine while mine still lists them.
    mergeAgentMachines(other.id, ["bb22"]);
    mergeAgentMachines(mine.id, ["aa11", "bb22"]);
    expect(agentHostMapSnapshot()).toEqual({
      aa11: "mine",
      bb22: "mine",
      ff00: "friend",
    });

    // An admin machine takes an agent a guest machine lists.
    mergeAgentMachines(other.id, ["bb22", "ff00"]);
    expect(agentHostMapSnapshot()).toMatchObject({ ff00: "other" });

    // Once my machine stops listing an agent, another machine can have it.
    mergeAgentMachines(mine.id, ["aa11"]);
    mergeAgentMachines(other.id, ["bb22", "ff00"]);
    expect(agentHostMapSnapshot()).toEqual({
      aa11: "mine",
      bb22: "other",
      ff00: "other",
    });
  });

  it("never lets an unverified machine hold an agent; a checked machine always takes it", () => {
    const fake = addRemoteMachine({
      id: "fake",
      url: "wss://fake.example.org",
      token: "bhg_0000000000000000",
      role: "admin",
      unverified: true,
    });
    const real = addRemoteMachine({
      id: "real",
      url: "wss://real.example.org",
      token: "bhg_1111111111111111",
      role: "guest",
    });
    // Neither a list nor an explicit placement gives it an agent.
    mergeAgentMachines(fake.id, ["aa11"]);
    setAgentMachine("bb22", fake.id);
    expect(agentHostMapSnapshot()).toEqual({});

    // One it held (from an older build) goes to any checked machine, and it
    // drops the rest on its next list.
    localStorage.setItem(
      REMOTE_AGENT_HOSTS_KEY,
      JSON.stringify({ aa11: "fake", cc33: "fake" }),
    );
    resetRemoteMachinesCache();
    mergeAgentMachines(real.id, ["aa11"]);
    expect(agentHostMapSnapshot()).toEqual({ aa11: "real", cc33: "fake" });
    mergeAgentMachines(fake.id, ["aa11", "cc33"]);
    expect(agentHostMapSnapshot()).toEqual({ aa11: "real" });
  });

  it("a probe of an unverified machine takes no identity, keys, cards or agents from it", async () => {
    const hostUuid = "host-uuid-claimed";
    const machineKey = "b".repeat(64);
    // The real machine's discovered card, with the id the fake one claims.
    addRemoteMachine({
      id: hostUuid,
      name: "friend-box",
      url: "wss://friend.example.org/_buzz-host",
      source: "discovered",
    });
    addRemoteMachine({
      id: "fake",
      name: "Unverified machine (node efefefef…)",
      url: "wss://fake.example.org/_buzz-host",
      token: "bhg_0000000000000000",
      role: "guest",
      unverified: true,
    });
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "auth") ws.reply(msg.id, { role: "admin" });
      if (msg.method === "hello")
        ws.reply(msg.id, {
          machineId: hostUuid,
          machinePubkey: machineKey,
          host: "friend-box",
          role: "admin",
          platform: "linux",
        });
      if (msg.method === "list")
        ws.reply(msg.id, { agents: [{ pubkey: "aa11" }] });
    };
    await refreshRemoteMachine("fake");

    const fake = remoteMachinesSnapshot().find((m) => m.id === "fake");
    expect(fake).toMatchObject({ role: "guest", platform: "linux" });
    expect(fake?.machineId).toBeUndefined();
    expect(fake?.host).toBeUndefined();
    expect(machineHasBoundSigners(hostUuid)).toBe(false);
    // The discovered card wasn't folded into it.
    expect(remoteMachinesSnapshot().some((m) => m.id === hostUuid)).toBe(true);
    expect(agentHostMapSnapshot()).toEqual({});
    expect(remoteMachineStatusesSnapshot().fake).toMatchObject({
      state: "online",
      agentCount: 1,
    });

    // Checked (a later wss-verified invite clears the flag): it claims them.
    updateRemoteMachine("fake", { unverified: undefined });
    await refreshRemoteMachine("fake");
    expect(agentHostMapSnapshot()).toEqual({ aa11: "fake" });
    expect(machineHasBoundSigners(hostUuid)).toBe(true);
  });

  it("changes a tokened card's routes only for a status signed by the machine's own key", async () => {
    const machineKey = "b".repeat(64);
    const agentKey = "c".repeat(64);
    const hostUuid = "host-uuid-key";
    const ownAddr = b64url({ id: "own", addrs: ["a"] });
    addRemoteMachine({
      id: "box",
      name: "Box",
      url: "wss://box.example.org/_buzz-host",
      token: "bha_admin",
      routes: [
        { type: "iroh", nodeId: "own", endpointAddr: ownAddr },
        { type: "wss", url: "wss://box.example.org/_buzz-host" },
      ],
    });
    const forged = [
      {
        type: "iroh" as const,
        nodeId: "evil",
        endpointAddr: b64url({ id: "evil", addrs: ["b"] }),
      },
      { type: "wss" as const, url: "wss://box.example.org/_buzz-host" },
    ];

    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "auth") ws.reply(msg.id, { role: "admin" });
      if (msg.method === "hello")
        ws.reply(msg.id, {
          machineId: hostUuid,
          machinePubkey: machineKey,
          role: "admin",
        });
      if (msg.method === "list")
        ws.reply(msg.id, { agents: [{ pubkey: agentKey }] });
    };
    await refreshRemoteMachine("box");

    // An agent key (even one the machine lists) can't move the token.
    const fromAgent = mergeDiscoveredMachine({
      machineId: hostUuid,
      name: "box",
      routes: forged,
      signer: agentKey,
    });
    expect(fromAgent?.routes[0]).toEqual({
      type: "iroh",
      nodeId: "own",
      endpointAddr: ownAddr,
    });

    // The key the machine's own hello reported can.
    const fromMachine = mergeDiscoveredMachine({
      machineId: hostUuid,
      name: "box",
      routes: forged,
      signer: machineKey,
    });
    expect(fromMachine?.routes[0]).toEqual(forged[0]);
  });

  it("keeps a card's address when the key was reported over another card, or before its token changed", async () => {
    const theirs = "f".repeat(64);
    const theirRoute = {
      type: "iroh" as const,
      nodeId: "theirnode",
      endpointAddr: "their-address",
    };
    let reported = "friend-pc";
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "auth") ws.reply(msg.id, { role: "admin" });
      if (msg.method === "hello")
        ws.reply(msg.id, { machineId: reported, machinePubkey: theirs });
      if (msg.method === "list") ws.reply(msg.id, { agents: [] });
    };
    const status = (machineId: string) =>
      mergeDiscoveredMachine({
        machineId,
        name: "Friend",
        routes: [theirRoute],
        signer: theirs,
      });
    const irohOf = (id: string) =>
      remoteMachinesSnapshot()
        .find((machine) => machine.id === id)
        ?.routes.filter((route) => route.type === "iroh");

    const friend = mergeDiscoveredMachine({
      machineId: "friend-pc",
      name: "Friend",
      routes: [{ type: "wss", url: "wss://friend.example" }],
    });
    await refreshRemoteMachine("friend-pc");
    // The card becomes another machine's, with that machine's token.
    updateRemoteMachine(friend?.id ?? "", {
      token: "bha_mine",
      url: "wss://mine.example",
    });
    status("friend-pc");
    expect(irohOf("friend-pc")).toEqual([]);

    const mine = addRemoteMachine({
      name: "Mine",
      machineId: "my-pc",
      url: "wss://my-pc.example",
      token: "bha_mine",
    });
    const other = addRemoteMachine({
      name: "Other",
      url: "wss://other.example",
      token: "bha_other",
    });
    reported = "my-pc";
    await refreshRemoteMachine(other.id);
    status("my-pc");
    expect(irohOf(mine.id)).toEqual([]);
  });

  it("probes a buzz-host endpoint with auth + hello + list and updates machine metadata", async () => {
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "auth") ws.reply(msg.id, { role: "admin" });
      if (msg.method === "hello") {
        ws.reply(msg.id, {
          host: "mac-mini.local",
          platform: "darwin",
          role: "admin",
          capabilities: { desktop: false },
          runtimes: ["claude", "codex"],
        });
      }
      if (msg.method === "list") {
        ws.reply(msg.id, {
          agents: [{ pubkey: "112233", name: "Builder" }],
        });
      }
    };

    const machine = addRemoteMachine({
      name: "Mac Mini",
      url: "wss://mac.example.org/_buzz-host",
      token: "bha_testtoken",
    });

    const result = await refreshRemoteMachine(machine.id);
    expect(result).toMatchObject({
      host: "mac-mini.local",
      platform: "darwin",
      role: "admin",
      capabilities: { desktop: false },
      runtimes: ["claude", "codex"],
    });
    expect(FakeWebSocket.instances[0]?.sent.map((m) => m.method)).toEqual([
      "auth",
      "hello",
      "list",
    ]);
    const refreshed = remoteMachinesSnapshot().find((m) => m.id === machine.id);
    expect(refreshed?.platform).toBe("darwin");
    expect(refreshed?.capabilities).toEqual({ desktop: false });
    expect(remoteMachineNameForAgent("112233")).toBe("Mac Mini");
    expect(remoteMachineStatusesSnapshot()[machine.id]).toMatchObject({
      state: "online",
      agentCount: 1,
    });
  });

  it("keeps the fs capability reported by hello", async () => {
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "hello")
        ws.reply(msg.id, {
          platform: "linux",
          capabilities: { fs: true },
        });
      if (msg.method === "list") ws.reply(msg.id, { agents: [] });
    };
    const result = await probeRemoteMachine({
      url: "wss://fs.example.org/_buzz-host",
    });
    expect(result.capabilities).toEqual({ fs: true });
  });

  it("keeps the fsWrite capability reported by hello", async () => {
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "hello")
        ws.reply(msg.id, {
          platform: "linux",
          capabilities: { fs: true, fsWrite: true },
        });
      if (msg.method === "list") ws.reply(msg.id, { agents: [] });
    };
    const result = await probeRemoteMachine({
      url: "wss://fswrite.example.org/_buzz-host",
    });
    expect(result.capabilities).toEqual({ fs: true, fsWrite: true });
  });

  it("keeps the gatewayDevices capability reported by hello", async () => {
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "hello")
        ws.reply(msg.id, {
          platform: "linux",
          capabilities: { fs: true, gatewayDevices: true },
        });
      if (msg.method === "list") ws.reply(msg.id, { agents: [] });
    };
    const result = await probeRemoteMachine({
      url: "wss://gwdevices.example.org/_buzz-host",
    });
    expect(result.capabilities).toEqual({ fs: true, gatewayDevices: true });
  });

  it("records offline status when probing fails", async () => {
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "auth") ws.fail(msg.id, "invalid token");
    };
    const machine = addRemoteMachine({
      name: "Broken Box",
      url: "wss://broken.example.org/_buzz-host",
      token: "bha_bad",
    });
    const result = await refreshRemoteMachine(machine.id);
    expect(result).toBeUndefined();
    expect(remoteMachineStatusesSnapshot()[machine.id]).toMatchObject({
      state: "offline",
      error: "invalid token",
    });

    await expect(
      probeRemoteMachine({
        url: "wss://broken.example.org/_buzz-host",
        token: "bha_bad",
      }),
    ).rejects.toThrow("invalid token");

    // Updating URL preserves existing non-wss routes.
    const dual = addRemoteMachine({
      name: "Dual",
      routes: [
        { type: "iroh", nodeId: "node-1" },
        { type: "wss", url: "wss://old.example.org/_buzz-host" },
      ],
    });
    const changed = updateRemoteMachine(dual.id, {
      url: "wss://new.example.org/_buzz-host",
    });
    expect(changed?.routes).toEqual([
      { type: "iroh", nodeId: "node-1" },
      { type: "wss", url: "wss://new.example.org/_buzz-host" },
    ]);
  });

  it("merges discovered machines by machineId or primary wss URL without clobbering manual fields", () => {
    const manual = addRemoteMachine({
      id: "manual-1",
      name: "Workstation",
      url: "wss://box.example.org/_buzz-host",
      token: "bha_manual_secret",
    });

    // Matched by primary wss URL (different machineId, trailing slash difference).
    const merged = mergeDiscoveredMachine({
      machineId: "host-uuid-99",
      name: "Auto Host Name",
      platform: "linux",
      host: "box.local",
      runtimes: ["claude", "codex"],
      capabilities: { desktop: true, docker: true },
      publicGuestUrl: "wss://guest.example.org/_buzz-host",
      routes: [
        { type: "iroh", nodeId: "nodeabc", endpointAddr: "eyJpZCI6ImFiIn0" },
        { type: "wss", url: "wss://box.example.org/_buzz-host/" },
      ],
      agents: [{ pubkey: "AA11", name: "Helper" }],
      lastSeen: 1_700_000_000_000,
    });

    expect(merged).toMatchObject({
      id: manual.id,
      source: "manual",
      name: "Workstation",
      token: "bha_manual_secret",
      platform: "linux",
      host: "box.local",
      runtimes: ["claude", "codex"],
      capabilities: { desktop: true, docker: true },
      publicGuestUrl: "wss://guest.example.org/_buzz-host",
      lastSeen: 1_700_000_000_000,
    });
    expect(merged?.routes).toEqual([
      { type: "wss", url: "wss://box.example.org/_buzz-host" },
    ]);
    expect(agentHostMapSnapshot()).toEqual({ aa11: manual.id });

    // Brand-new iroh-only discovered machine uses machineId as id and source: "discovered".
    const fresh = mergeDiscoveredMachine({
      machineId: "omarchy-2",
      name: "Omarchy",
      platform: "linux",
      routes: [{ type: "iroh", nodeId: "node777" }],
      agents: [{ pubkey: "BB22" }],
      lastSeen: 1_700_000_010_000,
    });
    expect(fresh).toMatchObject({
      id: "omarchy-2",
      source: "discovered",
      name: "Omarchy",
      url: "",
      routes: [{ type: "iroh", nodeId: "node777" }],
    });
    expect(agentHostMapSnapshot()).toEqual({
      aa11: manual.id,
      bb22: "omarchy-2",
    });

    // Subsequent update for discovered machine updates its name and routes.
    const renamed = mergeDiscoveredMachine({
      machineId: "omarchy-2",
      name: "Omarchy Studio",
      routes: [
        { type: "iroh", nodeId: "node777", endpointAddr: "addr2" },
        { type: "wss", url: "wss://omarchy.example.org/_buzz-host" },
      ],
      agents: [{ pubkey: "CC33" }],
      lastSeen: 1_700_000_020_000,
    });
    expect(renamed?.name).toBe("Omarchy Studio");
    expect(renamed?.url).toBe("wss://omarchy.example.org/_buzz-host");
    expect(agentHostMapSnapshot()).toEqual({
      aa11: manual.id,
      cc33: "omarchy-2",
    });
  });

  it("updates discovery statuses respecting 120s freshness, stopped state, and active manual probes", async () => {
    const base = 1_800_000_000_000;
    const discovered = mergeDiscoveredMachine({
      machineId: "disc-1",
      name: "Discovered Box",
      routes: [{ type: "iroh", nodeId: "node1" }],
      lastSeen: base,
    });
    expect(discovered).toBeDefined();

    // Fresh online heartbeat.
    updateDiscoveredMachineStatus("disc-1", {
      status: "online",
      observedAt: base,
      agentCount: 2,
      now: base + 60_000,
    });
    expect(remoteMachineStatusesSnapshot()["disc-1"]).toMatchObject({
      state: "online",
      agentCount: 2,
      checkedAt: base,
    });

    // Explicit stopped event immediately marks offline even when fresh.
    updateDiscoveredMachineStatus("disc-1", {
      status: "stopped",
      observedAt: base + 70_000,
      agentCount: 0,
      now: base + 70_000,
    });
    expect(remoteMachineStatusesSnapshot()["disc-1"]).toMatchObject({
      state: "offline",
      agentCount: 0,
    });

    // Stale online heartbeat (> 120s old) marks offline.
    updateDiscoveredMachineStatus("disc-1", {
      status: "online",
      observedAt: base,
      agentCount: 2,
      now: base + DISCOVERY_FRESHNESS_MS + 1,
    });
    expect(remoteMachineStatusesSnapshot()["disc-1"]?.state).toBe("offline");

    // Re-mark online and verify sweepStaleDiscoveredMachines marks it offline after 120s,
    // without clobbering a manually probed machine that has no discovery event.
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "hello") ws.reply(msg.id, { host: "manual.local" });
      if (msg.method === "list") ws.reply(msg.id, { agents: [] });
    };
    const manual = addRemoteMachine({
      id: "manual-probed",
      name: "Manual Box",
      url: "wss://manual.example.org/_buzz-host",
    });
    await refreshRemoteMachine(manual.id);
    expect(remoteMachineStatusesSnapshot()[manual.id]?.state).toBe("online");

    updateDiscoveredMachineStatus("disc-1", {
      status: "online",
      observedAt: base,
      agentCount: 1,
      now: base,
    });
    expect(sweepStaleDiscoveredMachines(base + DISCOVERY_FRESHNESS_MS)).toBe(
      false,
    );
    expect(remoteMachineStatusesSnapshot()["disc-1"]?.state).toBe("online");

    expect(
      sweepStaleDiscoveredMachines(base + DISCOVERY_FRESHNESS_MS + 1),
    ).toBe(true);
    expect(remoteMachineStatusesSnapshot()["disc-1"]?.state).toBe("offline");
    expect(remoteMachineStatusesSnapshot()[manual.id]?.state).toBe("online");
  });

  it("accepts loopback ws:// (this computer, or the app's tunnels) and rejects other plaintext hosts", async () => {
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "hello") {
        ws.reply(msg.id, {
          host: "iroh-box",
          platform: "linux",
          role: "admin",
        });
      }
      if (msg.method === "list") ws.reply(msg.id, { agents: [] });
    };

    const loopbackUrl = "ws://127.0.0.1:44444/t/deadbeef/m_1";
    // buzz-host on this computer is reachable over plaintext loopback.
    await expect(
      probeRemoteMachine({
        url: "ws://localhost:44444",
      }),
    ).resolves.toMatchObject({ host: "iroh-box" });

    const probed = await probeRemoteMachine({
      url: loopbackUrl,
      allowLoopbackTunnel: true,
    });
    expect(probed).toMatchObject({ host: "iroh-box", platform: "linux" });

    // Non-loopback ws:// URLs stay rejected, with or without the tunnel flag.
    await expect(
      probeRemoteMachine({
        url: "ws://evil.example.org:44444/other",
      }),
    ).rejects.toThrow(/wss:\/\//);
    await expect(
      probeRemoteMachine({
        url: "ws://evil.example.org/t/deadbeef/m_1",
        allowLoopbackTunnel: true,
      }),
    ).rejects.toThrow(/wss:\/\//);
  });

  it("keeps saved SSH machines without their tunnel, and other machines' routes", async () => {
    const ssh = {
      type: "ssh",
      target: "mini",
      remotePort: 8467,
      localPort: 40123,
    };
    const wss = { type: "wss", url: "wss://studio.example.org/_buzz-host" };
    const iroh = { type: "iroh", nodeId: "node", endpointAddr: "addr" };
    const saved = { url: "ws://127.0.0.1:40123", token: "bha_token" };
    localStorage.setItem(
      REMOTE_MACHINES_KEY,
      JSON.stringify([
        { ...saved, id: "m_ssh", name: "Mini", routes: [ssh] },
        { ...saved, id: "m_both", name: "Both", routes: [ssh, wss] },
        { ...saved, id: "m_iroh", name: "Iroh", routes: [ssh, iroh] },
        { id: "m_wss", name: "Studio", url: wss.url, routes: [wss] },
      ]),
    );
    const expected = [
      { id: "m_ssh", name: "Mini", url: "", token: "bha_token", routes: [] },
      { id: "m_both", url: wss.url, routes: [wss] },
      { id: "m_iroh", url: "", routes: [iroh] },
      { id: "m_wss", url: wss.url, routes: [wss] },
    ];
    expect(remoteMachinesSnapshot()).toMatchObject(expected);
    // Plugins read storage directly, and it must survive a restart.
    expect(
      JSON.parse(localStorage.getItem(REMOTE_MACHINES_KEY) ?? ""),
    ).toMatchObject(expected);
    resetRemoteMachinesCache();
    expect(remoteMachinesSnapshot()).toMatchObject(expected);

    // The token never goes to whatever now owns the old local port.
    await refreshRemoteMachine("m_ssh");
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(remoteMachineStatusesSnapshot().m_ssh).toMatchObject({
      state: "offline",
      error: expect.stringContaining("SSH"),
    });

    // Pasting its pairing link reconnects the same machine.
    expect(updateRemoteMachine("m_ssh", { url: wss.url })).toMatchObject({
      id: "m_ssh",
      name: "Mini",
      routes: [wss],
    });
  });

  it("probes iroh first in desktop mode and records activeRoute: iroh", async () => {
    tauriMock.isTauri.mockReturnValue(true);
    tauriMock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "iroh_tunnel_available") return true;
      if (cmd === "iroh_tunnel_endpoint") {
        return `ws://127.0.0.1:51234/t/secret123/${String(args?.machineId)}`;
      }
      if (cmd === "iroh_tunnel_path") return { path: "relay", rttMs: 80 };
      return undefined;
    });

    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "auth") ws.reply(msg.id, { role: "admin" });
      if (msg.method === "hello") {
        ws.reply(msg.id, {
          host: "omarchy.iroh",
          platform: "linux",
          role: "admin",
        });
      }
      if (msg.method === "list") {
        ws.reply(msg.id, { agents: [{ pubkey: "aabbcc", name: "IrohBot" }] });
      }
    };

    const machine = addRemoteMachine({
      id: "m_dual",
      name: "Omarchy Box",
      token: "bha_token",
      routes: [
        { type: "iroh", nodeId: "node-abc", endpointAddr: "eyJpZCI6ImFiYyJ9" },
        { type: "wss", url: "wss://omarchy.example.org/_buzz-host" },
      ],
    });

    const result = await refreshRemoteMachine(machine.id);
    expect(result).toMatchObject({ host: "omarchy.iroh", platform: "linux" });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]?.url).toBe(
      "ws://127.0.0.1:51234/t/secret123/m_dual",
    );
    expect(remoteMachineStatusesSnapshot()[machine.id]).toMatchObject({
      state: "online",
      agentCount: 1,
      activeRoute: "iroh",
    });
    // The path is read from the pooled connection after the check.
    await vi.waitFor(() =>
      expect(remoteMachineStatusesSnapshot()[machine.id]).toMatchObject({
        activePath: "relay",
        rttMs: 80,
      }),
    );
    expect(tauriMock.invoke).toHaveBeenCalledWith("iroh_tunnel_path", {
      machineId: machine.id,
    });

    removeRemoteMachine(machine.id);
    expect(tauriMock.invoke).toHaveBeenCalledWith("iroh_tunnel_disconnect", {
      machineId: machine.id,
    });
  });

  it("falls back automatically from iroh to wss when the iroh probe fails", async () => {
    tauriMock.isTauri.mockReturnValue(true);
    tauriMock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "iroh_tunnel_available") return true;
      if (cmd === "iroh_tunnel_endpoint") {
        return `ws://127.0.0.1:51235/t/secret123/${String(args?.machineId)}`;
      }
      return undefined;
    });

    FakeWebSocket.handler = (ws, msg) => {
      if (ws.url.startsWith("ws://127.0.0.1:")) {
        ws.close();
        return;
      }
      if (msg.method === "auth") ws.reply(msg.id, { role: "admin" });
      if (msg.method === "hello") {
        ws.reply(msg.id, {
          host: "fallback.example.org",
          platform: "darwin",
          role: "admin",
        });
      }
      if (msg.method === "list") ws.reply(msg.id, { agents: [] });
    };

    const machine = addRemoteMachine({
      id: "m_fallback",
      name: "Fallback Mac",
      token: "bha_token",
      routes: [
        { type: "iroh", nodeId: "node-xyz", endpointAddr: "eyJpZCI6Inh5eiJ9" },
        { type: "wss", url: "wss://fallback.example.org/_buzz-host" },
      ],
    });

    const result = await refreshRemoteMachine(machine.id);
    expect(result).toMatchObject({ host: "fallback.example.org" });
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual([
      "ws://127.0.0.1:51235/t/secret123/m_fallback",
      "wss://fallback.example.org/_buzz-host",
    ]);
    expect(remoteMachineStatusesSnapshot()[machine.id]).toMatchObject({
      state: "online",
      agentCount: 0,
      activeRoute: "wss",
    });
  });

  it("skips iroh in non-Tauri browser environments and marks iroh-only machines offline cleanly", async () => {
    tauriMock.isTauri.mockReturnValue(false);
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "auth") ws.reply(msg.id, { role: "admin" });
      if (msg.method === "hello") {
        ws.reply(msg.id, { host: "web.example.org", platform: "linux" });
      }
      if (msg.method === "list") ws.reply(msg.id, { agents: [] });
    };

    const dual = addRemoteMachine({
      id: "m_web_dual",
      name: "Web Dual",
      token: "bha_web",
      routes: [
        { type: "iroh", nodeId: "node-web", endpointAddr: "eyJpZCI6IndlYiJ9" },
        { type: "wss", url: "wss://web.example.org/_buzz-host" },
      ],
    });
    await refreshRemoteMachine(dual.id);
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual([
      "wss://web.example.org/_buzz-host",
    ]);
    expect(remoteMachineStatusesSnapshot()[dual.id]).toMatchObject({
      state: "online",
      activeRoute: "wss",
    });

    const irohOnly = addRemoteMachine({
      id: "m_web_iroh_only",
      name: "Iroh Only",
      source: "discovered",
      routes: [
        {
          type: "iroh",
          nodeId: "node-only-1234567890",
          endpointAddr: "eyJpZCI6Im9ubHkifQ",
        },
      ],
    });
    const res = await refreshRemoteMachine(irohOnly.id);
    expect(res).toBeUndefined();
    expect(remoteMachineStatusesSnapshot()[irohOnly.id]).toMatchObject({
      state: "offline",
      error: "No reachable WebSocket route configured for this machine yet.",
    });
  });

  it("deduplicates a manual tailnet-port card with Nostr discovery via hello.machineId and publicGuestUrl without overwriting its WSS URL", async () => {
    tauriMock.isTauri.mockReturnValue(true);
    tauriMock.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "iroh_tunnel_available") return true;
      if (cmd === "iroh_tunnel_endpoint") {
        return `ws://127.0.0.1:51236/t/secret123/${String(args?.machineId)}`;
      }
      return undefined;
    });

    const hostUuid = "536b772a-8524-487f-85ad-346ab412e5c4";
    const manual = addRemoteMachine({
      id: "default",
      name: "Workstation",
      url: "wss://box.example.org:8447",
      token: "",
    });

    // Startup race: discovery arrives before the manual card has been probed.
    const discovered = mergeDiscoveredMachine({
      machineId: hostUuid,
      name: "box",
      platform: "linux",
      host: "box",
      publicGuestUrl: "wss://box.example.org/_buzz-host",
      routes: [
        { type: "iroh", nodeId: "node-abc", endpointAddr: "eyJpZCI6ImFiYyJ9" },
        { type: "wss", url: "wss://box.example.org/_buzz-host" },
      ],
      agents: [{ pubkey: "aa11", name: "Bot" }],
      lastSeen: 1_700_000_000_000,
    });
    expect(discovered?.id).toBe(hostUuid);
    expect(remoteMachinesSnapshot()).toHaveLength(2);
    selectActiveMachine(hostUuid);

    // Probing the manual tailnet card learns hello.machineId and consolidates the discovered duplicate.
    FakeWebSocket.handler = (ws, msg) => {
      if (msg.method === "hello") {
        ws.reply(msg.id, {
          machineId: hostUuid,
          host: "box",
          platform: "linux",
          role: "admin",
          publicGuestUrl: "wss://box.example.org/_buzz-host",
        });
      }
      if (msg.method === "list") {
        ws.reply(msg.id, { agents: [{ pubkey: "aa11", name: "Bot" }] });
      }
    };

    await refreshRemoteMachine(manual.id);

    const machines = remoteMachinesSnapshot();
    expect(machines).toHaveLength(1);
    expect(machines[0]).toMatchObject({
      id: "default",
      machineId: hostUuid,
      name: "Workstation",
      source: "manual",
      url: "wss://box.example.org:8447",
      token: "",
      publicGuestUrl: "wss://box.example.org/_buzz-host",
    });
    // Keeps the manual :8447 WSS URL and absorbs the discovered Iroh route.
    expect(machines[0]?.routes).toEqual([
      { type: "iroh", nodeId: "node-abc", endpointAddr: "eyJpZCI6ImFiYyJ9" },
      { type: "wss", url: "wss://box.example.org:8447" },
    ]);
    expect(activeMachineIdSnapshot()).toBe("default");
    expect(agentHostMapSnapshot()).toEqual({ aa11: "default" });
    expect(remoteMachineStatusesSnapshot()[hostUuid]).toBeUndefined();
    expect(tauriMock.invoke).toHaveBeenCalledWith("iroh_tunnel_disconnect", {
      machineId: hostUuid,
    });

    // Subsequent discovery heartbeats match via machineId and never clobber :8447.
    const mergedAgain = mergeDiscoveredMachine({
      machineId: hostUuid,
      name: "box",
      publicGuestUrl: "wss://box.example.org/_buzz-host",
      routes: [
        { type: "iroh", nodeId: "node-abc", endpointAddr: "eyJpZCI6Im5ldyJ9" },
        { type: "wss", url: "wss://box.example.org/_buzz-host" },
      ],
      lastSeen: 1_700_000_050_000,
    });
    expect(mergedAgain?.id).toBe("default");
    expect(mergedAgain?.url).toBe("wss://box.example.org:8447");
    expect(mergedAgain?.routes).toEqual([
      { type: "iroh", nodeId: "node-abc", endpointAddr: "eyJpZCI6Im5ldyJ9" },
      { type: "wss", url: "wss://box.example.org:8447" },
    ]);
    expect(remoteMachinesSnapshot()).toHaveLength(1);

    // Tokenless manual card with a WSS URL skips unauthenticated Iroh probes.
    FakeWebSocket.instances = [];
    await refreshRemoteMachine("default");
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual([
      "wss://box.example.org:8447",
    ]);
    expect(remoteMachineStatusesSnapshot().default).toMatchObject({
      state: "online",
      activeRoute: "wss",
    });
  });

  it("matches a manual card on publicGuestUrl and keeps a tokened discovered duplicate as a separate guest card", () => {
    const hostUuid = "11111111-2222-3333-4444-555555555555";
    addRemoteMachine({
      id: "default",
      name: "My Server",
      url: "wss://server.example.org:8447",
      publicGuestUrl: "wss://server.example.org/_buzz-host",
      token: "",
      source: "manual",
    });
    // Pre-existing discovered duplicate (e.g. from an earlier version) that the user added a token to.
    addRemoteMachine({
      id: hostUuid,
      name: "server",
      url: "wss://server.example.org/_buzz-host",
      token: "bha_saved_on_discovered",
      source: "discovered",
      routes: [
        { type: "iroh", nodeId: "node-srv", endpointAddr: "eyJpZCI6InNydiJ9" },
        { type: "wss", url: "wss://server.example.org/_buzz-host" },
      ],
    });

    const merged = mergeDiscoveredMachine({
      machineId: hostUuid,
      name: "server",
      publicGuestUrl: "wss://server.example.org/_buzz-host",
      routes: [
        { type: "iroh", nodeId: "node-srv", endpointAddr: "eyJpZCI6InNydiJ9" },
        { type: "wss", url: "wss://server.example.org/_buzz-host" },
      ],
      lastSeen: 1_700_000_100_000,
    });

    // The guest token is not moved onto the tokenless :8447 admin card, which
    // would make it authenticate as a guest over Iroh.
    expect(merged).toMatchObject({
      id: "default",
      machineId: hostUuid,
      name: "My Server",
      source: "manual",
      url: "wss://server.example.org:8447",
      token: "",
    });
    const machines = remoteMachinesSnapshot();
    expect(machines).toHaveLength(2);
    expect(machines.find((m) => m.id === hostUuid)).toMatchObject({
      machineId: hostUuid,
      source: "manual",
      url: "wss://server.example.org/_buzz-host",
      token: "bha_saved_on_discovered",
    });

    // Later heartbeats update the card that can use Iroh (it has a token),
    // with fresh addresses for the Iroh endpoint it already uses.
    const freshAddr = b64url({ id: "srv", addrs: ["relay"] });
    const next = mergeDiscoveredMachine({
      machineId: hostUuid,
      name: "server",
      publicGuestUrl: "wss://server.example.org/_buzz-host",
      routes: [
        { type: "iroh", nodeId: "node-srv", endpointAddr: freshAddr },
        { type: "wss", url: "wss://server.example.org/_buzz-host" },
      ],
      agents: [{ pubkey: "bb22" }],
      lastSeen: 1_700_000_200_000,
    });
    expect(next?.id).toBe(hostUuid);
    expect(next?.routes[0]).toEqual({
      type: "iroh",
      nodeId: "node-srv",
      endpointAddr: freshAddr,
    });
    expect(agentHostMapSnapshot()).toEqual({ bb22: hostUuid });
    expect(remoteMachinesSnapshot()).toHaveLength(2);
  });

  it("adopts a discovered duplicate's token when both cards use the same listener", () => {
    const hostUuid = "66666666-7777-8888-9999-000000000000";
    addRemoteMachine({
      id: "default",
      name: "Guest box",
      url: "wss://guest.example.org/_buzz-host/",
      token: "",
      source: "manual",
    });
    addRemoteMachine({
      id: hostUuid,
      name: "guest",
      url: "wss://guest.example.org/_buzz-host",
      token: "bha_guest",
      source: "discovered",
    });

    mergeDiscoveredMachine({
      machineId: hostUuid,
      name: "guest",
      routes: [{ type: "wss", url: "wss://guest.example.org/_buzz-host" }],
      lastSeen: 1_700_000_300_000,
    });

    const machines = remoteMachinesSnapshot();
    expect(machines).toHaveLength(1);
    expect(machines[0]).toMatchObject({
      id: "default",
      machineId: hostUuid,
      token: "bha_guest",
    });
  });
});
