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
  isOwnMachine,
  mergeAgentMachines,
  mergeDiscoveredMachine,
  machineForAgent,
  possibleSameMachine,
  refreshAllRemoteMachines,
  refreshRemoteMachine,
  type RemoteMachineRoute,
  remoteMachinesSnapshot,
  remoteMachineStatusesSnapshot,
  removeRemoteMachine,
  resetRemoteMachinesCache,
  setAgentMachine,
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
  /** Fails to check a token: with this error, or without any answer. */
  fails?: string;
  /** Holds its answers back until this settles. */
  slow?: Promise<unknown>;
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
    if (at.fails === "silent") return;
    const error = at.refuses?.includes(params.token)
      ? "Invalid or revoked access token"
      : at.fails;
    const answer = method === "auth" && error ? { id, error } : { id, result };
    const data = JSON.stringify(answer);
    if (at.slow && method !== "auth")
      void at.slow.then(() => this.onmessage?.({ data }));
    else queueMicrotask(() => this.onmessage?.({ data }));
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
  vi.restoreAllMocks();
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

  it.each(["found by itself", "not found yet"])(
    "leaves another machine's card its name and address, this computer %s",
    async (found) => {
      // An older version could save this computer's token there.
      const theirs = save(other, "Other", "bha_owner");
      if (found === "found by itself")
        status("here", here.hello.machinePubkey, [iroh(here.iroh)]);
      const { machine } = await adopt();
      expect(machine).toMatchObject({ url: LOOPBACK, token: "bha_owner" });
      expect(remoteMachinesSnapshot()).toHaveLength(2);
      expect(card(theirs)).toMatchObject({
        name: "Other",
        url: other.url,
        token: "",
      });
      await refreshAllRemoteMachines();
      expect(other.tokens).toEqual([]);
    },
  );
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

  it("hears an agent it got while a check was under way", async () => {
    const id = save(studio, "Studio", "bha_studio");
    await refreshRemoteMachine(id);
    let answer = () => {};
    studio.slow = new Promise<void>((done) => {
      answer = done;
    });
    const check = refreshRemoteMachine(id);
    await vi.waitFor(() =>
      expect(remoteMachineStatusesSnapshot()[id]?.state).toBe("checking"),
    );
    setAgentMachine(key("e"), id);
    // The machine made its list before that.
    answer();
    await check;
    expect(machineForAgent(key("e"))?.id).toBe(id);
    expect(status("studio", key("e"), [iroh(studio.iroh)])?.id).toBe(id);
    // One it stopped listing long ago signs for it no more.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
    await refreshRemoteMachine(id);
    expect(status("studio", key("e"), [iroh(studio.iroh)])).toBeUndefined();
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
  /** Lets the check at a signed address, which nobody waits for, finish. */
  const settled = () => new Promise((done) => setTimeout(done, 20));
  const check = (id: string) => refreshRemoteMachine(id).then(settled);
  const checkAll = () => refreshAllRemoteMachines().then(settled);
  /** The card added by hand that the found card's hint names. */
  const hint = () => {
    const found = card("studio");
    return found && possibleSameMachine(found, remoteMachinesSnapshot())?.id;
  };
  /** The studio at another address, without a public one in its status. */
  const studioAt = (url: string) => {
    const front = { ...studio, url, agents: [agent], tokens: [] };
    hosts = [studio, front, other];
    return front;
  };
  const findByLink = () => find(studio, [iroh(studio.iroh)]);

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
      await checkAll();
      find(studio);
      await checkAll();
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
    await check(theirs);
    expect(holder()).toBe(found);
    // The machine that has them says so once they are gone from it.
    status("studio", studio.hello.machinePubkey, [wss(studio.url)]);
    await check(theirs);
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

  it.each([
    ["its own", () => other.iroh],
    ["the found one's", () => studio.iroh],
  ])(
    "is made when a machine added first, naming %s private link, turns out to be another one",
    async (_whose, link) => {
      other.hello = { ...studio.hello, irohNodeId: link() };
      studio.refuses = ["bha_other"];
      other.agents = [agent];
      const theirs = add(other, "bha_other");
      await check(theirs);
      expect(holder()).toBe(theirs);
      find(studio);
      await vi.waitFor(() => expect(holder()).toBe("studio"));
      await checkAll();
      find(studio);
      expect(holder()).toBe("studio");
      expect(card("studio")?.url).toBe(studio.url);
      expect(irohOf(theirs)).toEqual([]);
    },
  );

  describe("beside a card of another machine that reports its id and key", () => {
    const added = key("f");
    /** A status that agent signs, as the found machine's own would be. */
    const speaks = () =>
      status("studio", added, [wss(other.url)], [added])?.id ?? "";
    const claims = async () => {
      other.hello = { ...studio.hello, irohNodeId: other.iroh };
      studio.refuses = ["bha_other"];
      const theirs = add(other, "bha_other");
      await check(theirs);
      return theirs;
    };
    const place = (id: string) => {
      setAgentMachine(added, id);
      other.agents = [added];
    };
    const unchanged = (before: unknown) => {
      expect(card("studio")).toEqual(before);
      expect(holder()).toBe("studio");
      // Its own next status still counts.
      expect(find(studio)).toBe("studio");
    };

    it.each(["checked", "not checked yet", "removed again", "reopened"])(
      "is only changed by its own agents, the other card %s",
      async (then) => {
        await check(find(studio));
        const theirs = await claims();
        if (then === "not checked yet")
          updateRemoteMachine(theirs, { checkedId: undefined });
        place(theirs);
        expect(machineForAgent(added)?.id).toBe(theirs);
        if (then === "removed again") removeRemoteMachine(theirs);
        if (then === "reopened") resetRemoteMachinesCache();
        const before = card("studio");
        expect(speaks()).not.toBe("studio");
        unchanged(before);
        // The other card's agent stays where it is.
        if (then !== "removed again")
          expect(machineForAgent(added)?.id).toBe(theirs);
      },
    );

    it.each(["kept", "removed"])(
      "is only changed by its own agents when it is found later, the other card %s",
      async (then) => {
        const theirs = await claims();
        place(theirs);
        await check(theirs);
        if (then === "removed") removeRemoteMachine(theirs);
        find(studio);
        await vi.waitFor(() => expect(card("studio")?.url).toBe(studio.url));
        find(studio);
        const before = card("studio");
        expect(speaks()).not.toBe("studio");
        unchanged(before);
      },
    );
  });

  it("tells which cards added by hand are the person's own", async () => {
    const own = (id: string) => {
      const saved = card(id);
      return saved && isOwnMachine(saved);
    };
    const mine = add(studio, "bha_studio");
    const theirs = add(other, "bha_other");
    await checkAll();
    // Both say "admin"; no signed status has named either yet.
    expect([own(mine), own(theirs)]).toEqual([false, false]);
    find(studio);
    other.hello = { ...studio.hello, irohNodeId: other.iroh };
    await checkAll();
    expect([own(mine), own(theirs)]).toEqual([true, false]);
    // One that is only shared stays someone else's, whatever names it.
    studio.hello.role = "guest";
    await check(mine);
    expect(own(mine)).toBe(false);
  });

  it("isn't changed by a status of a machine that turned out to be another", async () => {
    const theirs = add(other, "bha_other");
    const found = find(studio);
    other.hello.machineId = "studio";
    await check(theirs);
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
    await check("other");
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
      await check(id);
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
    await check(id);
    expect(holder()).toBe(found);
    removeRemoteMachine(found);
    find(studio);
    await check(id);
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
    await check(machine?.id ?? "");
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(machine?.id);
  });

  it.each([LOOPBACK, "ws://127.0.0.1:9000"])(
    "of this computer joins its card added by hand at %s once it is turned on",
    async (url) => {
      localStatus = { installKind: "portable", loopbackUrl: LOOPBACK };
      here.agents = [agent];
      hosts = [here, { ...here, url, iroh: "tunnel" }];
      const say = () =>
        status("here", here.hello.machinePubkey, [iroh(key("1"))], [agent]);
      say();
      // Its private link doesn't answer, so Buzz can't tell yet.
      here.iroh = "unreachable";
      const mine = add(here, "bha_owner", url);
      await check(mine);
      expect(remoteMachinesSnapshot()).toHaveLength(2);
      for (let times = 0; times < 2; times++) {
        const { machine } = await adopt({ pubkey: key("1") });
        await check(machine?.id ?? "");
        say();
        expect(remoteMachinesSnapshot()).toMatchObject([
          { id: mine, name: "By hand", url: LOOPBACK, token: "bha_owner" },
        ]);
        expect(holder()).toBe(mine);
      }
    },
  );

  it.each([undefined, "before"])(
    "of this computer joins its card when Buzz reads the id %s here",
    async (machineId) => {
      here.agents = [agent];
      const url = "ws://127.0.0.1:9000";
      hosts = [here, { ...here, url, iroh: "tunnel" }];
      here.iroh = "unreachable";
      const say = () =>
        status("here", here.hello.machinePubkey, [iroh(key("1"))], [agent]);
      say();
      const mine = add(here, "bha_owner", url);
      await check(mine);
      const { machine } = await adopt({
        pubkey: key("1"),
        machineId,
      } as Partial<LocalHostUpResult>);
      await check(machine?.id ?? "");
      say();
      expect(remoteMachinesSnapshot()).toMatchObject([
        { id: mine, name: "By hand", url: LOOPBACK, token: "bha_owner" },
      ]);
      expect(holder()).toBe(mine);
    },
  );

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
    await check(shared);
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
    await check(id);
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
    await check(id);
    studio.refuses = ["bha_studio"];
    mergeDiscoveredMachine({
      machineId: "studio",
      name: "Old",
      routes: [iroh(studio.iroh)],
      agents: [{ pubkey: agent }],
      signer: studio.hello.machinePubkey as string,
      lastSeen: Date.now() - 600_000,
    });
    await check(id);
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(id);
  });

  it("doesn't leave its id to a card checked to be another machine when it is removed", async () => {
    const theirs = add(other, "bha_other");
    find(studio);
    other.hello.machineId = "studio";
    other.agents = [agent];
    await check(theirs);
    removeRemoteMachine("studio");
    await check(theirs);
    find(studio);
    expect(card("studio")?.url).toBe(studio.url);
    expect(holder()).toBe("studio");
  });

  it("gives its agents to its own card when another machine's card had them", async () => {
    other.hello = { ...studio.hello, irohNodeId: other.iroh };
    other.agents = [agent];
    studio.refuses = ["bha_other"];
    await check(add(other, "bha_other"));
    const mine = add(studio, "bha_studio");
    await check(mine);
    find(studio);
    await vi.waitFor(() => expect(holder()).toBe(mine));
  });

  it("doesn't change the private link of another machine's card", async () => {
    other.hello = { ...studio.hello, irohNodeId: other.iroh };
    other.agents = [agent];
    studio.refuses = ["bha_other"];
    const theirs = addRemoteMachine({
      name: "Other",
      token: "bha_other",
      routes: [iroh(other.iroh)],
    }).id;
    await check(theirs);
    find(studio);
    await vi.waitFor(() => expect(holder()).toBe("studio"));
    expect(irohOf(theirs)).toEqual([other.iroh]);
  });

  it("follows its machine's new private link once it is known to be that machine", async () => {
    const id = addRemoteMachine({
      name: "Studio",
      token: "bha_studio",
      routes: [iroh(studio.iroh)],
    }).id;
    await check(id);
    findByLink();
    studio.iroh = key("4");
    findByLink();
    expect(irohOf(id)).toEqual([key("4")]);
  });

  it.each(["refused", "a guest's"])(
    "isn't kept from a tailnet card whose token is %s",
    async (token) => {
      const front = { ...studio, url: "wss://studio.tail.ts.net:8447" };
      front.agents = [agent];
      front.iroh = key("9");
      hosts = [studio, front];
      if (token === "refused") studio.refuses = ["bha_old"];
      else {
        find(studio);
        studio.hello = { ...studio.hello, role: "guest" };
      }
      const id = add(front, "bha_old");
      await check(id);
      if (token !== "refused") removeRemoteMachine("studio");
      find(studio);
      await settled();
      expect(remoteMachinesSnapshot()).toHaveLength(1);
      expect(holder()).toBe(id);
    },
  );

  it.each([
    ["another port of its tailnet name", "studio.tail.ts.net", 1],
    ["another port of a name that isn't", "studio.example", 2],
  ])("counts %s as its own address or not", async (_what, name, cards) => {
    const front = studioAt(`wss://${name}:8443/_buzz-host`);
    front.hello = { ...studio.hello, irohNodeId: undefined };
    find(studio, [wss(`wss://${name}/_buzz-host`)]);
    await check(add(front, ""));
    expect(remoteMachinesSnapshot()).toHaveLength(cards);
  });

  it("stays beside a card whose token its tailnet address doesn't name", async () => {
    const front = studioAt("wss://studio.tail.ts.net:8447");
    find(studio, [wss(front.url)]);
    other.hello = {
      ...studio.hello,
      irohNodeId: other.iroh,
      publicGuestUrl: front.url,
    };
    const theirs = add(other, "bha_other");
    await check(theirs);
    expect(card("studio")).toBeDefined();
    expect(holder()).toBe("studio");
  });

  it("is found again once the card that held its id is removed", async () => {
    other.hello = {
      ...studio.hello,
      irohNodeId: other.iroh,
      machinePubkey: other.hello.machinePubkey,
    };
    studio.refuses = ["bha_other"];
    const theirs = add(other, "bha_other");
    await check(theirs);
    status("studio", other.hello.machinePubkey, [wss(other.url)]);
    find(studio);
    expect(card("studio")).toBeUndefined();
    removeRemoteMachine(theirs);
    find(studio);
    expect(card("studio")?.url).toBe(studio.url);
    expect(holder()).toBe("studio");
  });

  it("asks about a tailnet card without a token, and joins it once removed", async () => {
    const front = studioAt("wss://studio.tail.ts.net:8447");
    findByLink();
    const id = add(front, "");
    await check(id);
    findByLink();
    expect(holder()).toBe("studio");
    expect(hint()).toBe(id);
    resetRemoteMachinesCache();
    expect(hint()).toBeUndefined();
    await check(id);
    expect(hint()).toBe(id);
    removeRemoteMachine("studio");
    findByLink();
    await check(id);
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(id);
  });

  it("stays beside a tailnet card whose old token it refuses, and asks", async () => {
    const front = studioAt("wss://studio.tail.ts.net:8447");
    studio.refuses = ["bha_old"];
    findByLink();
    const id = add(front, "bha_old");
    await check(id);
    findByLink();
    expect(hint()).toBe(id);
    expect(holder()).toBe("studio");
  });

  it("doesn't ask to join a card that is offline", async () => {
    const front = studioAt("wss://studio.tail.ts.net:8447");
    findByLink();
    const id = add(front, "");
    await check(id);
    expect(hint()).toBe(id);
    const again = check(id);
    expect(hint()).toBe(id);
    await again;
    front.down = true;
    closeMachineConnections();
    await check(id);
    expect(hint()).toBeUndefined();
    // Nor while it is checked again.
    const later = check(id);
    expect(remoteMachineStatusesSnapshot()[id]?.state).toBe("checking");
    expect(hint()).toBeUndefined();
    await later;
  });

  it("doesn't ask about a machine that says it is only shared", async () => {
    findByLink();
    other.hello = { ...studio.hello, role: "guest" };
    await check(add(other, "bhg_other"));
    expect(remoteMachinesSnapshot()).toHaveLength(2);
    expect(hint()).toBeUndefined();
  });

  it.each([
    ["refuses its token", () => (studio.refuses = ["bha_other"]), false],
    ["only shares with it", () => (studio.hello.role = "guest"), false],
    ["has another id now", () => (studio.hello.machineId = "new"), false],
    ["fails to answer", () => (studio.fails = "Internal error"), undefined],
    ["is off", () => (studio.down = true), undefined],
  ])("isn't the card's machine when it %s", async (_what, change, same) => {
    find(studio);
    other.hello = { ...studio.hello, publicGuestUrl: studio.url };
    other.agents = [agent];
    const id = add(other, "bha_other");
    change();
    await check(id);
    expect(card(id)?.checkedId).toEqual({
      machineId: "studio",
      ...(same === undefined ? {} : { same }),
    });
    expect(hint()).toBe(same === undefined ? id : undefined);
    expect(holder()).toBe("studio");
  });

  it("is compared again when the card gets another token", async () => {
    const front = studioAt("ws://127.0.0.1:9000");
    studio.refuses = ["bha_old"];
    find(studio);
    const id = add(front, "bha_old");
    await check(id);
    expect(card(id)?.checkedId?.same).toBe(false);
    updateRemoteMachine(id, { token: "bha_studio" });
    expect(card(id)?.checkedId).toBeUndefined();
    // Not with an answer that was about the token it had before, and at once
    // when that answer comes.
    studio.refuses = ["bha_old", "bha_studio"];
    await refreshRemoteMachine(id);
    updateRemoteMachine(id, { token: "bha_new" });
    await refreshRemoteMachine(id);
    await settled();
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(id);
  });

  it("isn't compared without end when the card keeps changing", async () => {
    const front = studioAt("ws://127.0.0.1:9000");
    find(studio);
    const id = add(front, "bha_0");
    let asked = 0;
    studio.tokens.push = () => {
      updateRemoteMachine(id, { token: `bha_${++asked}` });
      return asked;
    };
    await check(id);
    await settled();
    expect(asked).toBe(4);
    // The next usual check compares it.
    studio.tokens = [];
    await check(id);
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    expect(holder()).toBe(id);
  });

  it("isn't waited for when its private link never answers", async () => {
    const front = studioAt("ws://127.0.0.1:9000");
    findByLink();
    studio.fails = "silent";
    const id = add(front, "bha_studio");
    await refreshRemoteMachine(id);
    expect(remoteMachineStatusesSnapshot()[id]?.state).toBe("online");
    await check(id);
    await check(id);
    expect(studio.tokens).toHaveLength(1);
  });

  it("is looked for at most every 10 minutes when statuses come in", async () => {
    const front = studioAt("ws://127.0.0.1:9000");
    const id = add(front, "bha_studio");
    await check(id);
    studio.fails = "Internal error";
    const status = async () => {
      findByLink();
      await settled();
    };
    for (let n = 0; n < 3; n++) await status();
    expect(studio.tokens).toHaveLength(1);
    const later = Date.now() + 11 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await status();
    expect(studio.tokens).toHaveLength(2);
  });
});
