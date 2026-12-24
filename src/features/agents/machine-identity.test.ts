// @vitest-environment jsdom
// A machine speaks only for itself, and its token goes only to it. These run
// the real card list, status merge, start and connection code on a made-up
// network, and look at which machine is sent which token.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let localStatus:
  | { installKind: string; loopbackUrl: string; machineId?: string }
  | undefined;

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: async (command: string, args?: { endpointAddr?: string }) => {
    if (command === "iroh_tunnel_available") return true;
    if (command === "iroh_tunnel_endpoint")
      return `ws://127.0.0.1:1/t/${JSON.parse(atob(args?.endpointAddr ?? "")).id}`;
    if (command === "local_buzz_host_status") {
      return localStatus ?? new Promise(() => {});
    }
    throw new Error(command);
  },
}));

import {
  resetIrohTunnelCache,
  resolveMachineWebSocketCandidates,
} from "./iroh-tunnel";
import { adoptLocalBuzzHost, type LocalHostUpResult } from "./local-buzz-host";
import { closeMachineConnections } from "./machine-connection";
import {
  acceptMachineStatusSigner,
  addRemoteMachine,
  agentHostMapSnapshot,
  dropForeignIrohRoutes,
  findDiscoveredMachineMatch,
  mergeAgentMachines,
  mergeDiscoveredMachine,
  refreshAllRemoteMachines,
  refreshRemoteMachine,
  type RemoteMachineRoute,
  remoteMachinesSnapshot,
  remoteMachineStatusesSnapshot,
  removeRemoteMachine,
  resetRemoteMachinesCache,
  updateRemoteMachine,
} from "./remote-machines";

type Host = {
  /** Where it answers: its `wss` address and its Iroh key. */
  url: string;
  iroh: string;
  /** What it says about itself. */
  hello: Record<string, unknown>;
  agents: string[];
  tokens: string[];
  down?: boolean;
  /** Tokens it doesn't take. */
  refuses?: string[];
};

const key = (digit: string) => digit.repeat(64);
const LOOPBACK = "ws://127.0.0.1:8467";
let here: Host;
let studio: Host;
let other: Host;
let hosts: Host[];

const host = (id: string, url: string, digit: string): Host => ({
  url,
  iroh: key(digit),
  hello: {
    machineId: id,
    machinePubkey: key(digit === "1" ? "a" : digit === "2" ? "b" : "c"),
    irohNodeId: key(digit),
    role: "admin",
  },
  agents: [],
  tokens: [],
});

class Socket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly host: Host | undefined;
  constructor(url: string) {
    this.host = hosts.find(
      (h) => !h.down && (h.url === url || url.endsWith(`/t/${h.iroh}`)),
    );
    queueMicrotask(() => (this.host ? this.onopen?.() : this.onclose?.()));
  }
  send(raw: string) {
    const { id, method, params } = JSON.parse(raw);
    const at = this.host as Host;
    if (method === "auth") at.tokens.push(params.token);
    const result =
      method === "hello"
        ? at.hello
        : method === "list"
          ? { agents: at.agents.map((pubkey) => ({ pubkey })) }
          : {};
    const answer =
      method === "auth" && at.refuses?.includes(params.token)
        ? { id, error: "Invalid or revoked access token" }
        : { id, result };
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(answer) }));
  }
  close() {
    this.onclose?.();
  }
}

const iroh = (id: string): RemoteMachineRoute => ({
  type: "iroh",
  nodeId: id,
  endpointAddr: btoa(JSON.stringify({ id, addrs: ["relay"] })),
});
const wss = (url: string): RemoteMachineRoute => ({ type: "wss", url });

/** A status as discovery applies it: the signer is checked, then merged. */
const status = (
  machineId: string,
  signer: unknown,
  routes: RemoteMachineRoute[],
  agents: string[] = [],
) =>
  acceptMachineStatusSigner(machineId, signer as string, agents)
    ? mergeDiscoveredMachine({
        machineId,
        name: "From a status",
        routes,
        agents: agents.map((pubkey) => ({ pubkey })),
        signer: signer as string,
      })
    : undefined;

const card = (id: string) => remoteMachinesSnapshot().find((m) => m.id === id);
const irohOf = (id: string) =>
  card(id)?.routes.flatMap((r) => (r.type === "iroh" ? [r.nodeId] : []));
const save = (h: Host, name: string, token: string) =>
  addRemoteMachine({
    name,
    token,
    routes: [iroh(h.iroh), wss(h.url)],
    url: h.url,
    machineId: String(h.hello.machineId),
  }).id;
const adopt = (up: Partial<LocalHostUpResult> = {}) =>
  adoptLocalBuzzHost(
    {
      installKind: "portable",
      installed: false,
      version: "1",
      url: LOOPBACK,
      loopbackUrl: LOOPBACK,
      token: "bha_owner",
      pubkey: here.iroh,
      machineId: "here",
      ...up,
    } as LocalHostUpResult,
    { attestMachine: async () => false, activeRelays: () => [] },
  );

beforeEach(() => {
  closeMachineConnections();
  localStorage.clear();
  localStatus = undefined;
  resetRemoteMachinesCache();
  resetIrohTunnelCache();
  here = host("here", LOOPBACK, "1");
  studio = host("studio", "wss://studio.example/_buzz-host", "2");
  other = host("other", "wss://other.example/_buzz-host", "3");
  hosts = [here, studio, other];
  vi.stubGlobal("WebSocket", Socket);
});
afterEach(() => {
  closeMachineConnections();
  vi.unstubAllGlobals();
});

describe("a machine speaks only for itself", () => {
  it.each(["before", "after"])(
    "keeps each card at its own address when two report one id, %s a check",
    async (when) => {
      const mine = save(studio, "Studio", "bha_studio");
      const theirs = save(other, "Other", "bha_other");
      if (when === "after") await refreshRemoteMachine(mine);
      other.hello.machineId = "studio";
      await refreshRemoteMachine(theirs);
      status("studio", other.hello.machinePubkey, [iroh(other.iroh)]);
      expect(irohOf(mine)).toEqual([studio.iroh]);
      await refreshAllRemoteMachines();
      expect(other.tokens).not.toContain("bha_studio");
    },
  );

  it("keeps each card's name and agents when two report one id", async () => {
    const mine = save(studio, "Studio", "bha_studio");
    await refreshRemoteMachine(mine);
    const before = card(mine);
    const theirs = save(other, "Other", "bha_other");
    other.hello.machineId = "studio";
    await refreshRemoteMachine(theirs);
    status("studio", other.hello.machinePubkey, [iroh(other.iroh)], [key("e")]);
    expect(card(mine)).toEqual(before);
    expect(agentHostMapSnapshot()[key("e")]).toBe(theirs);
    // The real one is still heard.
    studio.iroh = key("4");
    status("studio", studio.hello.machinePubkey, [iroh(studio.iroh)]);
    expect(irohOf(mine)).toEqual([key("4")]);
  });

  it("gives a card without a token only its own machine's address", async () => {
    const mine = addRemoteMachine({
      name: "Studio",
      url: studio.url,
      machineId: "studio",
    }).id;
    await refreshRemoteMachine(mine);
    const theirs = save(other, "Other", "bha_other");
    other.hello.machineId = "studio";
    await refreshRemoteMachine(theirs);
    status("studio", other.hello.machinePubkey, [iroh(other.iroh)]);
    expect(irohOf(mine)).toEqual([]);
  });

  it("follows the machine a card was last pointed at", async () => {
    const id = save(other, "Other", "bha_other");
    await refreshRemoteMachine(id);
    updateRemoteMachine(id, {
      token: "bha_studio",
      routes: [iroh(studio.iroh), wss(studio.url)],
    });
    status("other", other.hello.machinePubkey, [iroh(other.iroh)]);
    expect(irohOf(id)).toEqual([studio.iroh]);
  });
});

describe("this computer's owner token", () => {
  it.each(["its id", "its public address"])(
    "is saved on this computer's card when another reports %s",
    async (claim) => {
      const theirs = save(other, "Other", "bha_other");
      other.hello = {
        ...other.hello,
        ...(claim === "its id"
          ? { machineId: "here" }
          : { publicGuestUrl: LOOPBACK }),
      };
      await refreshRemoteMachine(theirs);
      const { machine } = await adopt();
      expect(machine?.id).not.toBe(theirs);
      expect(card(theirs)?.token).toBe("bha_other");
      await refreshAllRemoteMachines();
      expect(new Set(other.tokens)).toEqual(new Set(["bha_other"]));
      expect(here.tokens).toContain("bha_owner");
    },
  );

  it("goes only to this computer's address when a found card changes its own", async () => {
    // A discovered card without a token, whose status names this computer.
    status("other", other.hello.machinePubkey, [iroh(other.iroh)]);
    await refreshRemoteMachine("other");
    status("other", other.hello.machinePubkey, [iroh(here.iroh)]);
    await adopt();
    status("other", other.hello.machinePubkey, [iroh(other.iroh)]);
    await refreshAllRemoteMachines();
    expect(other.tokens).not.toContain("bha_owner");
  });

  it("keeps this computer's card on this computer's address", async () => {
    const id = addRemoteMachine({
      name: "My computer",
      token: "bha_owner",
      machineId: "here",
      routes: [iroh(other.iroh), wss(LOOPBACK)],
    }).id;
    await refreshAllRemoteMachines();
    const { machine } = await adopt();
    expect(machine).toMatchObject({ id, name: "My computer" });
    status("here", other.hello.machinePubkey, [iroh(other.iroh)]);
    await refreshAllRemoteMachines();
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(irohOf(id)).toEqual([here.iroh]);
    expect(other.tokens).toEqual([]);
  });

  it("is kept only on a card with this computer's address", async () => {
    const theirs = addRemoteMachine({
      name: "Other",
      token: "bha_owner",
      machineId: "here",
      routes: [wss(other.url), iroh(here.iroh)],
    }).id;
    await adopt();
    expect(card(theirs)?.url).toBe(LOOPBACK);
    // With a card of this computer's own, the other one only loses the token.
    updateRemoteMachine(theirs, { url: "", routes: [] });
    updateRemoteMachine(theirs, { url: other.url });
    const own = addRemoteMachine({ url: LOOPBACK, token: "bha_owner" }).id;
    expect((await adopt()).machine?.id).toBe(own);
    expect(card(theirs)).toMatchObject({ name: "Other", token: "" });
    await refreshAllRemoteMachines();
    expect(other.tokens).toEqual([]);
  });
});

describe("a card's private link", () => {
  it("belongs to the machine at the card's address", async () => {
    const id = save(studio, "Studio", "bha_studio");
    updateRemoteMachine(id, { routes: [iroh(other.iroh), wss(studio.url)] });
    await dropForeignIrohRoutes();
    expect(card(id)).toMatchObject({ name: "Studio", token: "bha_studio" });
    expect(irohOf(id)).toEqual([]);
    expect(other.tokens).toEqual([]);
    // Its own next status brings the private link back.
    status("studio", studio.hello.machinePubkey, [iroh(studio.iroh)]);
    expect(irohOf(id)).toEqual([studio.iroh]);
  });

  it("stays when it is the machine's own, or the machine doesn't say", async () => {
    const good = save(studio, "Studio", "bha_studio");
    const away = save(other, "Other", "bha_other");
    other.down = true;
    const before = remoteMachinesSnapshot();
    await dropForeignIrohRoutes();
    other.down = false;
    // buzz-host from before it named its Iroh key.
    delete other.hello.irohNodeId;
    updateRemoteMachine(away, { routes: [iroh(key("5")), wss(other.url)] });
    await dropForeignIrohRoutes();
    expect(card(good)).toEqual(before[0]);
    expect(irohOf(away)).toEqual([key("5")]);
  });
});

describe("normal life", () => {
  it("follows a machine to its new address, also a late one", async () => {
    const id = addRemoteMachine({
      name: "Studio",
      url: studio.url,
      token: "bha_studio",
    }).id;
    await refreshRemoteMachine(id);
    expect(irohOf(id)).toEqual([]);
    status("studio", studio.hello.machinePubkey, [iroh(studio.iroh)]);
    expect(irohOf(id)).toEqual([studio.iroh]);
    studio.iroh = key("4");
    // Saved cards keep what they learned over a restart.
    resetRemoteMachinesCache();
    status("studio", studio.hello.machinePubkey, [iroh(studio.iroh)]);
    await refreshRemoteMachine(id);
    expect(irohOf(id)).toEqual([key("4")]);
    expect(remoteMachinesSnapshot()).toHaveLength(1);
  });

  it("learns a reinstalled machine's new key once it connects", async () => {
    const id = save(studio, "Studio", "bha_studio");
    await refreshRemoteMachine(id);
    studio.hello.machinePubkey = key("d");
    studio.iroh = key("4");
    expect(status("studio", key("d"), [iroh(key("4"))])).toBeUndefined();
    await refreshRemoteMachine(id);
    status("studio", key("d"), [iroh(key("4"))]);
    expect(irohOf(id)).toEqual([key("4")]);
  });

  it("keeps a shared card's link fresh beside an own card of that machine", async () => {
    const own = addRemoteMachine({ name: "Admin", url: studio.url }).id;
    await refreshRemoteMachine(own);
    const shared = addRemoteMachine({
      name: "Shared",
      token: "bhg_studio",
      role: "guest",
      machineId: "studio",
      routes: [iroh(studio.iroh), wss(studio.url)],
    }).id;
    const fresh = {
      ...iroh(studio.iroh),
      endpointAddr: btoa(JSON.stringify({ id: studio.iroh, addrs: ["new"] })),
    };
    status("studio", studio.hello.machinePubkey, [fresh]);
    expect(card(shared)?.routes[0]).toEqual(fresh);
    expect(card(shared)).toMatchObject({ name: "Shared", token: "bhg_studio" });
  });

  it.each(["none", "portable"])(
    "keeps using the private link when a tunnel to a machine is closed, own buzz-host: %s",
    async (installKind) => {
      localStatus = { installKind, loopbackUrl: LOOPBACK };
      studio.url = "ws://127.0.0.1:9000";
      const id = save(studio, "Studio", "bha_studio");
      studio.url = "ws://closed";
      await refreshRemoteMachine(id);
      expect(remoteMachineStatusesSnapshot()[id]?.state).toBe("online");
      // An agent's desktop view gets the address that works, too.
      const saved = card(id);
      const [first] = saved
        ? await resolveMachineWebSocketCandidates(saved, { path: "/desktop" })
        : [];
      expect(first?.routeType).toBe("iroh");
    },
  );

  it.each([true, false])(
    "keeps a tunnelled machine's card when another machine answers there, own buzz-host known: %s",
    async (known) => {
      localStatus = { installKind: "none", loopbackUrl: LOOPBACK };
      studio.url = "ws://127.0.0.1:9000";
      const id = save(studio, "Studio", "bha_studio");
      if (known) await refreshRemoteMachine(id);
      closeMachineConnections();
      const before = card(id);
      other.url = studio.url;
      studio.url = "ws://closed";
      studio.down = true;
      other.agents = [key("e")];
      await dropForeignIrohRoutes();
      await refreshRemoteMachine(id);
      expect(remoteMachineStatusesSnapshot()[id]?.state).toBe("offline");
      expect(card(id)).toEqual(before);
      expect(agentHostMapSnapshot()[key("e")]).toBeUndefined();
      studio.down = false;
      await refreshRemoteMachine(id);
      expect(remoteMachineStatusesSnapshot()[id]).toMatchObject({
        state: "online",
        activeRoute: "iroh",
      });
    },
  );

  it("connects through an open tunnel without waiting for this computer's status", async () => {
    studio.url = "ws://127.0.0.1:9000";
    const id = save(studio, "Studio", "bha_studio");
    updateRemoteMachine(id, { routes: [iroh(other.iroh), wss(studio.url)] });
    await refreshRemoteMachine(id);
    expect(remoteMachineStatusesSnapshot()[id]?.state).toBe("online");
    // The machine there also says which private link is its own.
    expect(irohOf(id)).toEqual([]);
  });

  it("prefers the private link to a tunnel's address once this computer is known", async () => {
    localStatus = { installKind: "none", loopbackUrl: LOOPBACK };
    studio.url = "ws://127.0.0.1:9000";
    const id = save(studio, "Studio", "bha_studio");
    await refreshRemoteMachine(id);
    closeMachineConnections();
    other.url = studio.url;
    studio.url = "ws://closed";
    await refreshRemoteMachine(id);
    expect(remoteMachineStatusesSnapshot()[id]).toMatchObject({
      state: "online",
      activeRoute: "iroh",
    });
    expect(other.tokens).toEqual([]);
  });

  it("keeps a tunnelled machine's card while the machine is off", async () => {
    localStatus = { installKind: "none", loopbackUrl: LOOPBACK };
    studio.url = "ws://127.0.0.1:9000";
    const id = save(studio, "Studio", "bha_studio");
    await refreshRemoteMachine(id);
    // Its last status names no private link.
    status("studio", studio.hello.machinePubkey, [wss("wss://studio.example")]);
    expect(irohOf(id)).toEqual([]);
    other.url = studio.url;
    studio.url = "ws://closed";
    await refreshRemoteMachine(id);
    expect(remoteMachineStatusesSnapshot()[id]?.state).toBe("offline");
    expect(card(id)?.machineId).toBe("studio");
    status("studio", studio.hello.machinePubkey, [iroh(studio.iroh)]);
    await refreshRemoteMachine(id);
    expect(remoteMachineStatusesSnapshot()[id]).toMatchObject({
      state: "online",
      activeRoute: "iroh",
    });
  });

  it("keeps a tunnelled machine's private link while this computer's status is late", async () => {
    studio.url = "ws://127.0.0.1:9000";
    const id = save(studio, "Studio", "bha_studio");
    const before = card(id);
    other.url = studio.url;
    studio.url = "ws://closed";
    vi.useFakeTimers();
    try {
      const start = dropForeignIrohRoutes().then(() =>
        refreshRemoteMachine(id),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await start;
    } finally {
      vi.useRealTimers();
    }
    expect(card(id)).toEqual(before);
  });

  it("stays online on this computer when its buzz-host was reinstalled", async () => {
    localStatus = {
      installKind: "portable",
      loopbackUrl: LOOPBACK,
      machineId: "here",
    };
    const id = save(here, "Desk", "bha_owner");
    updateRemoteMachine(id, { machineId: "before" });
    await refreshRemoteMachine(id);
    expect(remoteMachineStatusesSnapshot()[id]).toMatchObject({
      state: "online",
      activeRoute: "wss",
    });
    expect(card(id)?.machineId).toBe("here");
  });

  it.each([LOOPBACK, "ws://127.0.0.1:8400"])(
    "reaches this computer only at its own address, card at %s",
    async (url) => {
      localStatus = {
        installKind: "portable",
        loopbackUrl: LOOPBACK,
        machineId: "here",
      };
      here.down = true;
      const id = addRemoteMachine({
        token: "bha_owner",
        machineId: "here",
        routes: [iroh(other.iroh), wss(url)],
      }).id;
      await refreshRemoteMachine(id);
      expect(remoteMachineStatusesSnapshot()[id]?.state).toBe("offline");
      expect(other.tokens).toEqual([]);
    },
  );

  it("moves this computer's agents off a second card that loses its token", async () => {
    here.agents = [key("e")];
    const second = addRemoteMachine({
      name: "By domain",
      url: "wss://desk.example/_buzz-host",
      token: "bha_owner",
      role: "admin",
    }).id;
    mergeAgentMachines(second, here.agents);
    const own = addRemoteMachine({ url: LOOPBACK, token: "bha_owner" }).id;
    await adopt();
    await refreshRemoteMachine(own);
    expect(agentHostMapSnapshot()[key("e")]).toBe(own);
  });

  it("starts with this computer's card as it was, and keeps its agents", async () => {
    const { machine } = await adopt();
    here.agents = [key("e")];
    await refreshRemoteMachine(machine?.id ?? "");
    updateRemoteMachine(machine?.id ?? "", { name: "Desk" });
    await adopt();
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(card(machine?.id ?? "")?.name).toBe("Desk");
    expect(agentHostMapSnapshot()[key("e")]).toBe(machine?.id);
  });
});

describe("a found card", () => {
  const agent = key("e");
  /** Buzz finds the machine by itself, with one agent. */
  const find = (h: Host, routes = [iroh(h.iroh), wss(h.url)]) => {
    h.agents = [agent];
    const id = String(h.hello.machineId);
    return status(id, h.hello.machinePubkey, routes, [agent])?.id ?? "";
  };
  const add = (h: Host, token: string, url = h.url) =>
    addRemoteMachine({ name: "By hand", url, token }).id;
  const holder = () => agentHostMapSnapshot()[agent];

  it.each(["its id", "its id and key", "its id, key and addresses"])(
    "keeps its place and its agents when another machine reports %s",
    async (claim) => {
      const theirs = add(other, "bha_other");
      const found = find(studio);
      other.agents = [agent];
      other.hello = {
        machineId: "studio",
        role: "admin",
        ...(claim === "its id"
          ? {}
          : { machinePubkey: studio.hello.machinePubkey }),
        ...(claim.endsWith("addresses")
          ? { irohNodeId: studio.iroh, publicGuestUrl: studio.url }
          : {}),
      };
      studio.refuses = ["bha_other"];
      await refreshAllRemoteMachines();
      find(studio);
      await refreshAllRemoteMachines();
      expect(card(found)).toMatchObject({
        url: studio.url,
        machineId: "studio",
      });
      expect(holder()).toBe(found);
      expect(card(theirs)?.url).toBe(other.url);
      expect(irohOf(theirs)).toEqual([]);
    },
  );

  it("keeps its agents when another machine lists them under its own id", async () => {
    const theirs = add(other, "bha_other");
    const found = find(studio);
    other.agents = [agent];
    await refreshRemoteMachine(theirs);
    expect(holder()).toBe(found);
    // The machine that has them says so once they are gone from it.
    status("studio", studio.hello.machinePubkey, [wss(studio.url)]);
    await refreshRemoteMachine(theirs);
    expect(holder()).toBe(theirs);
  });

  it("isn't replaced by adding a machine that only reports its id", () => {
    find(studio);
    expect(
      findDiscoveredMachineMatch({ machineId: "studio", url: other.url }),
    ).toBeUndefined();
    expect(
      findDiscoveredMachineMatch({ machineId: "studio", url: studio.url })?.id,
    ).toBe("studio");
  });

  it("is made when a machine added first turns out to be another one", async () => {
    other.hello = { ...studio.hello, irohNodeId: other.iroh };
    studio.refuses = ["bha_other"];
    other.agents = [agent];
    const theirs = add(other, "bha_other");
    await refreshRemoteMachine(theirs);
    expect(holder()).toBe(theirs);
    find(studio);
    await vi.waitFor(() => expect(holder()).toBe("studio"));
    await refreshAllRemoteMachines();
    find(studio);
    expect(holder()).toBe("studio");
    expect(card("studio")?.url).toBe(studio.url);
    expect(irohOf(theirs)).toEqual([]);
  });

  it("isn't changed by a status of a machine that turned out to be another", async () => {
    const theirs = add(other, "bha_other");
    const found = find(studio);
    other.hello.machineId = "studio";
    await refreshRemoteMachine(theirs);
    expect(card(theirs)?.checkedId?.same).toBe(false);
    const before = card(found);
    status("studio", other.hello.machinePubkey, [wss(other.url)], [agent]);
    expect(card(found)).toEqual(before);
    expect(holder()).toBe(found);
    expect(remoteMachinesSnapshot()).toHaveLength(2);
  });

  it("another found machine can't report its id", async () => {
    status("other", other.hello.machinePubkey, [wss(other.url)]);
    const found = find(studio);
    other.hello.machineId = "studio";
    other.agents = [agent];
    await refreshRemoteMachine("other");
    find(studio);
    expect(card("other")?.machineId).toBe("other");
    expect(holder()).toBe(found);
  });

  it.each([
    ["its own address", () => studio.url],
    ["its tailnet address", () => "wss://studio.example:8447"],
    ["a tunnel", () => "ws://127.0.0.1:9000"],
  ])("becomes one card with one added by hand at %s", async (_at, at) => {
    for (const first of ["found", "by hand"]) {
      localStorage.clear();
      resetRemoteMachinesCache();
      closeMachineConnections();
      const front = { ...studio, url: at(), agents: [agent] };
      hosts = [studio, front];
      if (first === "found") find(studio);
      const id = add(front, "bha_studio");
      await refreshRemoteMachine(id);
      find(studio);
      await vi.waitFor(() => expect(remoteMachinesSnapshot()).toHaveLength(1));
      expect(holder()).toBe(id);
      expect(card(id)).toMatchObject({ name: "By hand", url: at() });
    }
  });

  it("stays beside a tunnel that can't be checked until it is removed", async () => {
    const found = find(studio);
    // buzz-host from before it named its Iroh key.
    const front = { ...studio, url: "ws://127.0.0.1:9000", agents: [agent] };
    front.hello = { ...studio.hello, irohNodeId: undefined };
    hosts = [studio, front];
    const id = add(front, "bha_studio");
    await refreshRemoteMachine(id);
    expect(holder()).toBe(found);
    removeRemoteMachine(found);
    find(studio);
    await refreshRemoteMachine(id);
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(id);
  });

  it("of this computer becomes this computer's card", async () => {
    here.agents = [agent];
    status(
      "here",
      here.hello.machinePubkey,
      [wss("wss://desk.example")],
      [agent],
    );
    const { machine } = await adopt();
    await refreshRemoteMachine(machine?.id ?? "");
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(machine?.id);
  });

  it("joins a shared machine's card at the address it was shared with", async () => {
    find(studio);
    studio.hello = { machineId: "studio", role: "guest" };
    const shared = addRemoteMachine({
      name: "Shared",
      url: studio.url,
      token: "bhg_studio",
      role: "guest",
      machineId: "studio",
    }).id;
    await refreshRemoteMachine(shared);
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(shared);
  });

  it("isn't split off a card saved by an older version", async () => {
    studio.agents = [agent];
    studio.hello.irohNodeId = undefined;
    const front = { ...studio, url: "ws://127.0.0.1:9000" };
    hosts = [studio, front];
    const id = save(front, "Studio", "bha_studio");
    updateRemoteMachine(id, { routes: [wss(front.url)] });
    mergeAgentMachines(id, [agent]);
    resetRemoteMachinesCache();
    find(studio);
    await refreshRemoteMachine(id);
    find(studio);
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(id);
  });

  it("isn't made from an old status when the machine has a new private link", async () => {
    studio.agents = [agent];
    const front = { ...studio, url: "ws://127.0.0.1:9000" };
    front.hello = { ...studio.hello, irohNodeId: key("4") };
    hosts = [studio, front];
    const id = add(front, "bha_studio");
    await refreshRemoteMachine(id);
    studio.refuses = ["bha_studio"];
    mergeDiscoveredMachine({
      machineId: "studio",
      name: "Old",
      routes: [iroh(studio.iroh)],
      agents: [{ pubkey: agent }],
      signer: studio.hello.machinePubkey as string,
      lastSeen: Date.now() - 600_000,
    });
    await refreshRemoteMachine(id);
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(id);
  });
});
