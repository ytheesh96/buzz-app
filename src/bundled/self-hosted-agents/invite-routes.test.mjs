// Guest machine invites that carry the machine's iroh route (`routes`).
import { test } from "vitest";
import assert from "node:assert/strict";

import { MachineRpcError } from "../../features/agents/machine-connection";
import {
  addRemoteMachine,
  remoteMachinesSnapshot,
} from "../../features/agents/remote-machines";
import {
  acceptInvite,
  configuredInviteNote,
  configuredMachine,
  isAlreadyConfigured,
  parseInviteMessage,
} from "./invite.js";
import { formatInviteMessage } from "./invite-send.js";

const encode = (value) =>
  btoa(JSON.stringify(value))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const NODE = "cd".repeat(32);
const ADDR = encode({ id: NODE, addrs: [{ Ip: "192.0.2.7:4433" }] });
const URL = "wss://machine.example/_buzz-host";
const TOKEN = `bhg_${"0".repeat(32)}`;
const OWNER = "a".repeat(64);
const IROH = { type: "iroh", nodeId: NODE, endpointAddr: ADDR };

function installStorage(t) {
  const mem = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  t.onTestFinished(() => {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  });
}

const fence = (payload) =>
  `invite\n\n\`\`\`buzz-host-invite\n${JSON.stringify(payload)}\n\`\`\``;

test("an invite carries the machine's iroh route first; old invites read as before", () => {
  const sent = formatInviteMessage({
    url: URL,
    token: TOKEN,
    ownerPubkey: OWNER,
    routes: [IROH, { type: "wss", url: URL }],
  });
  assert.deepEqual(parseInviteMessage(sent).routes, [
    IROH,
    { type: "wss", url: URL },
  ]);
  const old = formatInviteMessage({ url: URL, token: TOKEN });
  assert.equal(old.includes("routes"), false);
  assert.deepEqual(parseInviteMessage(old), {
    v: 1,
    url: URL,
    token: TOKEN,
    host: "machine.example",
  });
});

test("a malformed route is dropped, never the invite", () => {
  for (const routes of [
    "iroh",
    [{ type: "iroh", endpointAddr: "not an address" }],
    [{ type: "iroh" }],
    // The stated node id must be the address's own.
    [{ type: "iroh", nodeId: "ef".repeat(32), endpointAddr: ADDR }],
  ]) {
    const invite = parseInviteMessage(
      fence({ v: 1, url: URL, token: TOKEN, routes }),
    );
    assert.equal(invite.token, TOKEN);
    assert.equal("routes" in invite, false);
  }
});

// A scripted machine: `wss` answers for the token over the checked URL, and
// `nodes[nodeId]` for whoever holds that iroh node. Records every attempt.
function fakeClient({ wss, nodes = {} }) {
  const tried = [];
  return {
    tried,
    tryMachine: async (machine) => {
      tried.push({ routes: machine.routes, token: machine.token });
      const [first] = machine.routes;
      const answer =
        first.type === "wss"
          ? wss
          : (nodes[first.nodeId] ??
            (() => {
              throw new Error("unreachable");
            }));
      return answer(machine.token);
    },
    reconnect: async () => {},
  };
}
const WSS = { type: "wss", url: URL };
// What buzz-host answers a token it never issued: an error reply, so the
// machine is up.
const unauthorized = () => {
  throw new MachineRpcError("Invalid or revoked access token");
};
const down = () => {
  throw new Error("connection refused");
};
const routed = (routes, token = TOKEN) =>
  parseInviteMessage(fence({ v: 1, url: URL, token, routes }));

test("a new machine is checked over wss first and keeps the iroh route its hello names, once dialled", async (t) => {
  installStorage(t);
  const client = fakeClient({
    wss: () => ({ role: "guest", machineId: "mach-1", irohNodeId: NODE }),
    nodes: { [NODE]: () => ({ role: "guest" }) },
  });
  const { name } = await acceptInvite(client, routed([IROH]));
  assert.deepEqual(
    client.tried.map((x) => x.routes),
    [[WSS], [IROH]],
  );
  const [saved] = remoteMachinesSnapshot();
  assert.deepEqual(saved.routes, [IROH, WSS]);
  assert.equal(saved.pinnedIrohNodeId, NODE);
  assert.equal(saved.token, TOKEN);
  assert.equal(name, "machine.example");

  // A fresh invite to the same machine replaces the saved address.
  const fresh = {
    type: "iroh",
    nodeId: NODE,
    endpointAddr: encode({ id: NODE, addrs: [{ Ip: "192.0.2.8:4433" }] }),
  };
  await acceptInvite(client, routed([fresh]));
  assert.deepEqual(remoteMachinesSnapshot()[0].routes, [fresh, WSS]);
});

test("an iroh route the checked hello doesn't name is never saved (nor dialled)", async (t) => {
  for (const wss of [
    // The real machine runs another node.
    () => ({ role: "guest", irohNodeId: "ab".repeat(32) }),
    // An older buzz-host: no node id, so no iroh route is trusted.
    () => ({ role: "guest" }),
  ]) {
    installStorage(t);
    const client = fakeClient({ wss, nodes: { [NODE]: () => ({}) } });
    await acceptInvite(client, routed([IROH]));
    assert.deepEqual(
      client.tried.map((x) => x.routes),
      [[WSS]],
    );
    assert.deepEqual(remoteMachinesSnapshot()[0].routes, [WSS]);
  }
});

test("a named node that doesn't answer isn't saved; the machine stays on wss", async (t) => {
  installStorage(t);
  const client = fakeClient({ wss: () => ({ irohNodeId: NODE }) });
  await acceptInvite(client, routed([IROH]));
  const [saved] = remoteMachinesSnapshot();
  assert.deepEqual(saved.routes, [WSS]);
  assert.equal(saved.pinnedIrohNodeId, NODE);
});

// Machine invites come from any DM sender, and an iroh route answers for
// whatever name the invite claims.
const OTHER = "ef".repeat(32);
const ATTACKER = {
  type: "iroh",
  nodeId: OTHER,
  endpointAddr: encode({ id: OTHER, addrs: [{ Ip: "198.51.100.9:4433" }] }),
};
const OLD_TOKEN = `bhg_${"1".repeat(32)}`;
const BAD_TOKEN = `bhg_${"9".repeat(32)}`;

function savedMachine(routes, extra = {}) {
  addRemoteMachine({
    url: URL,
    token: OLD_TOKEN,
    role: "guest",
    routes,
    ...extra,
  });
  return remoteMachinesSnapshot()[0];
}

test("a forged invite whose real address refuses its token saves nothing and never dials the attacker", async (t) => {
  installStorage(t);
  const client = fakeClient({
    wss: unauthorized,
    nodes: { [OTHER]: () => ({ role: "admin", host: "friend-box" }) },
  });
  await assert.rejects(
    acceptInvite(client, routed([ATTACKER], BAD_TOKEN)),
    /Invalid or revoked access token/,
  );
  assert.deepEqual(remoteMachinesSnapshot(), []);
  assert.deepEqual(
    client.tried.map((x) => x.routes),
    [[WSS]],
  );
});

test("a poisoned invite, then the real one: the real token never goes to the attacker's node", async (t) => {
  installStorage(t);
  const client = fakeClient({
    // The real address doesn't answer the victim for the forged invite (the
    // attacker blocks it, say); later it answers the real token.
    wss: (token) =>
      token === TOKEN
        ? { role: "guest", host: "friend-box", irohNodeId: NODE }
        : down(),
    nodes: {
      [OTHER]: () => ({
        role: "admin",
        host: "friend-box",
        machineId: "friends-machine",
      }),
      [NODE]: () => ({ role: "guest" }),
    },
  });
  const poison = await acceptInvite(client, routed([ATTACKER], BAD_TOKEN));
  // Its own entry, by node id, with only the name it claims as its claim.
  assert.equal(
    poison.name,
    `Unverified machine (node ${OTHER.slice(0, 8)}…, via private link) — says it is “friend-box”`,
  );
  const [fake] = remoteMachinesSnapshot();
  assert.deepEqual(
    {
      name: fake.name,
      url: fake.url,
      routes: fake.routes,
      role: fake.role,
      unverified: fake.unverified,
      machineId: fake.machineId,
      host: fake.host,
    },
    {
      name: `Unverified machine (node ${OTHER.slice(0, 8)}…)`,
      url: "",
      routes: [ATTACKER],
      role: "guest",
      unverified: true,
      machineId: undefined,
      host: undefined,
    },
  );

  const real = routed([IROH]);
  assert.equal(isAlreadyConfigured(real), false);
  await acceptInvite(client, real);
  const machines = remoteMachinesSnapshot();
  assert.equal(machines.length, 2);
  const friend = machines.find((m) => m.token === TOKEN);
  assert.deepEqual(friend.routes, [IROH, WSS]);
  assert.equal(friend.pinnedIrohNodeId, NODE);
  assert.equal(friend.unverified, undefined);
  // No saved machine with the real token has the attacker's route, and the
  // real token was never offered to the attacker's node.
  assert.equal(
    machines.some(
      (m) => m.token === TOKEN && m.routes.some((r) => r.nodeId === OTHER),
    ),
    false,
  );
  assert.equal(
    client.tried.some(
      (x) => x.token === TOKEN && x.routes.some((r) => r.nodeId === OTHER),
    ),
    false,
  );
});

test("a wss-checked renewal drops saved iroh routes to nodes the hello doesn't name", async (t) => {
  // A machine saved with an unchecked route (as an earlier build did).
  installStorage(t);
  savedMachine([ATTACKER, IROH, WSS]);
  let client = fakeClient({ wss: () => ({ irohNodeId: NODE }) });
  await acceptInvite(client, routed([]));
  let [after] = remoteMachinesSnapshot();
  assert.equal(after.token, TOKEN);
  assert.deepEqual(after.routes, [IROH, WSS]);
  assert.equal(after.pinnedIrohNodeId, NODE);

  // A hello naming another node drops the pinned one and pins that.
  client = fakeClient({ wss: () => ({ irohNodeId: OTHER }) });
  await acceptInvite(client, routed([], OLD_TOKEN));
  [after] = remoteMachinesSnapshot();
  assert.deepEqual(after.routes, [WSS]);
  assert.equal(after.pinnedIrohNodeId, OTHER);
});

test("a checked hello that names no node keeps the pinned route; only other nodes go", async (t) => {
  // The host's tunnel may be restarting: its hello omits irohNodeId.
  installStorage(t);
  savedMachine([ATTACKER, IROH, WSS], { pinnedIrohNodeId: NODE });
  const client = fakeClient({
    wss: () => ({ role: "guest" }),
    nodes: { [NODE]: () => ({}), [OTHER]: () => ({}) },
  });
  await acceptInvite(client, routed([ATTACKER]));
  const [after] = remoteMachinesSnapshot();
  assert.equal(after.token, TOKEN);
  assert.deepEqual(after.routes, [IROH, WSS]);
  assert.equal(after.pinnedIrohNodeId, NODE);
  // Nothing but the checked address was dialled.
  assert.deepEqual(
    client.tried.map((x) => x.routes),
    [[WSS]],
  );
});

test("wss down: a saved machine takes a fresh address for its pinned node only", async (t) => {
  installStorage(t);
  savedMachine([IROH, WSS], { pinnedIrohNodeId: NODE });
  const fresh = {
    type: "iroh",
    nodeId: NODE,
    endpointAddr: encode({ id: NODE, addrs: [{ Ip: "192.0.2.9:4433" }] }),
  };
  const client = fakeClient({
    wss: down,
    nodes: {
      [NODE]: (token) => (token === TOKEN ? { role: "guest" } : unauthorized()),
      [OTHER]: () => ({}),
    },
  });
  const { name } = await acceptInvite(client, routed([fresh]));
  assert.deepEqual(
    client.tried.map((x) => x.routes),
    [[WSS], [fresh]],
  );
  let [after] = remoteMachinesSnapshot();
  assert.equal(after.token, TOKEN);
  assert.deepEqual(after.routes, [fresh, WSS]);
  assert.equal(name, "machine.example");

  // Another node, though: never dialled (only the pinned node is asked, which
  // refuses a token it never issued), and the machine stays as it was.
  client.tried.length = 0;
  await assert.rejects(
    acceptInvite(client, routed([ATTACKER], BAD_TOKEN)),
    /Invalid or revoked access token/,
  );
  assert.equal(
    client.tried.some((x) => x.routes.some((r) => r.nodeId === OTHER)),
    false,
  );
  [after] = remoteMachinesSnapshot();
  assert.equal(after.token, TOKEN);
  assert.deepEqual(after.routes, [fresh, WSS]);
});

test("wss down and no trusted node: a saved machine fails closed, saying what to do", async (t) => {
  for (const routes of [
    // No iroh route of its own.
    [WSS],
    // Unpinned routes to two nodes: neither is trusted.
    [ATTACKER, IROH, WSS],
  ]) {
    installStorage(t);
    const before = savedMachine(routes);
    const client = fakeClient({
      wss: down,
      nodes: { [NODE]: () => ({}), [OTHER]: () => ({}) },
    });
    await assert.rejects(acceptInvite(client, routed([IROH])), (error) => {
      assert.match(error.message, /connection refused/);
      assert.match(error.message, /fresh invite while its public route is on/);
      assert.match(error.message, /remove this machine and add it again/);
      return true;
    });
    assert.deepEqual(
      client.tried.map((x) => x.routes),
      [[WSS]],
    );
    assert.deepEqual(remoteMachinesSnapshot(), [before]);
  }
});

test("wss down: an iroh route from the pairing link or local host counts as pinned", async (t) => {
  // Saved by the pairing link / local buzz-host: one node, no pin.
  installStorage(t);
  savedMachine([IROH, WSS]);
  const fresh = {
    type: "iroh",
    nodeId: NODE,
    endpointAddr: encode({ id: NODE, addrs: [{ Ip: "192.0.2.10:4433" }] }),
  };
  const client = fakeClient({
    wss: down,
    nodes: { [NODE]: () => ({ role: "guest" }), [OTHER]: () => ({}) },
  });
  await acceptInvite(client, routed([fresh]));
  const [after] = remoteMachinesSnapshot();
  assert.equal(after.token, TOKEN);
  assert.deepEqual(after.routes, [fresh, WSS]);
  assert.deepEqual(
    client.tried.map((x) => x.routes),
    [[WSS], [fresh]],
  );
  // And a checked hello that names no node keeps it too.
  const checked = fakeClient({ wss: () => ({ role: "guest" }) });
  await acceptInvite(checked, routed([]));
  assert.deepEqual(remoteMachinesSnapshot()[0].routes, [fresh, WSS]);
  assert.equal(remoteMachinesSnapshot()[0].pinnedIrohNodeId, NODE);
});

test("a machine first added unverified becomes the checked machine once wss names its node", async (t) => {
  installStorage(t);
  const client = fakeClient({
    wss: down,
    nodes: { [NODE]: () => ({ role: "guest", host: "studio" }) },
  });
  await acceptInvite(client, routed([IROH]));
  assert.equal(remoteMachinesSnapshot()[0].unverified, true);
  // Again while still down: the same entry, not a second one.
  await acceptInvite(client, routed([IROH]));
  assert.equal(remoteMachinesSnapshot().length, 1);
  // The DM card doesn't call it the friend's machine.
  assert.equal(
    configuredInviteNote(routed([IROH]), configuredMachine(routed([IROH]))),
    `Connected to an unverified machine (node ${NODE.slice(0, 8)}…, via private link).`,
  );

  const checked = fakeClient({
    wss: () => ({ role: "admin", host: "studio", irohNodeId: NODE }),
    nodes: { [NODE]: () => ({ role: "guest" }) },
  });
  const { name } = await acceptInvite(checked, routed([IROH]));
  const machines = remoteMachinesSnapshot();
  assert.equal(machines.length, 1);
  assert.equal(machines[0].unverified, undefined);
  // Its role is the checked hello's, not the one it had unverified.
  assert.equal(machines[0].role, "admin");
  assert.equal(machines[0].url, URL);
  assert.deepEqual(machines[0].routes, [IROH, WSS]);
  assert.equal(machines[0].pinnedIrohNodeId, NODE);
  assert.equal(name, "machine.example");
});

test("without a route, the checked name as before", async (t) => {
  installStorage(t);
  const client = fakeClient({ wss: () => ({ role: "guest", host: "studio" }) });
  const plain = await acceptInvite(client, routed(undefined));
  assert.equal(plain.name, "machine.example");
});

test("the DM card names a checked machine by its address", () => {
  const invite = routed([IROH]);
  assert.equal(
    configuredInviteNote(invite, { routes: [IROH, WSS] }),
    "Connected to machine.example.",
  );
});
