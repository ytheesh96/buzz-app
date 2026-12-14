// Guest machine invites that carry the machine's iroh route (`routes`).
import { test } from "vitest";
import assert from "node:assert/strict";

import {
  addRemoteMachine,
  remoteMachinesSnapshot,
} from "../../features/agents/remote-machines";
import { acceptInvite, parseInviteMessage } from "./invite.js";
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

test("accepting tries the machine over iroh first and saves the route", async (t) => {
  installStorage(t);
  const tried = [];
  const client = {
    tryMachine: async (machine) => {
      tried.push(machine.routes);
      return { role: "guest", machineId: "mach-1" };
    },
    reconnect: async () => {},
  };
  const invite = parseInviteMessage(
    fence({ v: 1, url: URL, token: TOKEN, routes: [IROH] }),
  );
  await acceptInvite(client, invite);
  assert.deepEqual(tried, [[IROH, { type: "wss", url: URL }]]);
  const [saved] = remoteMachinesSnapshot();
  assert.deepEqual(saved.routes, [IROH, { type: "wss", url: URL }]);
  assert.equal(saved.token, TOKEN);

  // A fresh invite to the same machine replaces the saved address.
  const fresh = encode({ id: NODE, addrs: [{ Ip: "192.0.2.8:4433" }] });
  await acceptInvite(
    client,
    parseInviteMessage(
      fence({
        v: 1,
        url: URL,
        token: TOKEN,
        routes: [{ type: "iroh", endpointAddr: fresh }],
      }),
    ),
  );
  const routes = remoteMachinesSnapshot()[0].routes;
  assert.deepEqual(routes, [
    { type: "iroh", nodeId: NODE, endpointAddr: fresh },
    { type: "wss", url: URL },
  ]);
});

// Machine invites come from any DM sender, and an iroh route answers for
// whatever name the invite claims: a saved machine never takes another node
// on the invite's word.
const OTHER = "ef".repeat(32);
const ATTACKER = {
  type: "iroh",
  nodeId: OTHER,
  endpointAddr: encode({ id: OTHER, addrs: [{ Ip: "198.51.100.9:4433" }] }),
};
const OLD_TOKEN = `bhg_${"1".repeat(32)}`;

function savedMachine(routes) {
  addRemoteMachine({ url: URL, token: OLD_TOKEN, role: "guest", routes });
  return remoteMachinesSnapshot()[0];
}

test("a saved machine ignores an invite's iroh route to another node", async (t) => {
  installStorage(t);
  const before = savedMachine([IROH, { type: "wss", url: URL }]);
  const tried = [];
  const client = {
    // The real machine (over its checked wss URL) doesn't know this token.
    tryMachine: async (machine) => {
      tried.push(machine.routes);
      if (machine.routes.some((r) => r.nodeId === OTHER))
        return { role: "guest", host: "fake" };
      throw new Error("unauthorized");
    },
    reconnect: async () => {},
  };
  const invite = parseInviteMessage(
    fence({ v: 1, url: URL, token: TOKEN, routes: [ATTACKER] }),
  );
  await assert.rejects(acceptInvite(client, invite), /unauthorized/);
  // Never dialed the attacker's node; the saved machine is untouched.
  assert.equal(
    tried.flat().some((r) => r.nodeId === OTHER),
    false,
  );
  assert.deepEqual(remoteMachinesSnapshot(), [before]);
});

test("a saved machine renews over wss as before and keeps its own route", async (t) => {
  installStorage(t);
  const before = savedMachine([IROH, { type: "wss", url: URL }]);
  const tried = [];
  // A real fresh token, but sent with another node's route: the token is
  // checked over wss before that node is trusted.
  const client = {
    tryMachine: async (machine) => {
      tried.push(machine.routes);
      return { role: "guest", host: "machine" };
    },
    reconnect: async () => {},
  };
  const { name } = await acceptInvite(
    client,
    parseInviteMessage(fence({ v: 1, url: URL, token: TOKEN, routes: [] })),
  );
  assert.deepEqual(tried, [[{ type: "wss", url: URL }]]);
  const [after] = remoteMachinesSnapshot();
  assert.equal(after.token, TOKEN);
  assert.deepEqual(after.routes, before.routes);
  assert.equal(name, "machine.example");
});

test("another node is taken only once its token passes over the checked wss URL", async (t) => {
  installStorage(t);
  savedMachine([{ type: "wss", url: URL }]);
  const tried = [];
  const client = {
    tryMachine: async (machine) => {
      tried.push(machine.routes);
      return { role: "guest" };
    },
    reconnect: async () => {},
  };
  await acceptInvite(
    client,
    parseInviteMessage(
      fence({ v: 1, url: URL, token: TOKEN, routes: [ATTACKER] }),
    ),
  );
  // Verified over wss alone, never over the new node first.
  assert.deepEqual(tried, [[{ type: "wss", url: URL }]]);
  assert.deepEqual(remoteMachinesSnapshot()[0].routes, [
    ATTACKER,
    { type: "wss", url: URL },
  ]);
});

test("a saved machine takes a fresh address for its own node", async (t) => {
  installStorage(t);
  savedMachine([IROH, { type: "wss", url: URL }]);
  const fresh = {
    type: "iroh",
    nodeId: NODE,
    endpointAddr: encode({ id: NODE, addrs: [{ Ip: "192.0.2.9:4433" }] }),
  };
  const tried = [];
  const client = {
    tryMachine: async (machine) => {
      tried.push(machine.routes);
      return { role: "guest" };
    },
    reconnect: async () => {},
  };
  const { name } = await acceptInvite(
    client,
    parseInviteMessage(
      fence({ v: 1, url: URL, token: TOKEN, routes: [fresh] }),
    ),
  );
  assert.deepEqual(tried, [[fresh, { type: "wss", url: URL }]]);
  const [after] = remoteMachinesSnapshot();
  assert.equal(after.token, TOKEN);
  assert.deepEqual(after.routes, [fresh, { type: "wss", url: URL }]);
  assert.equal(name, "machine.example");
});

test("a new machine reached by an invite's iroh route isn't called by the claimed name", async (t) => {
  installStorage(t);
  const client = {
    tryMachine: async () => ({ role: "guest", host: "studio" }),
    reconnect: async () => {},
  };
  const { name } = await acceptInvite(
    client,
    parseInviteMessage(fence({ v: 1, url: URL, token: TOKEN, routes: [IROH] })),
  );
  assert.equal(name, `studio (node ${NODE.slice(0, 8)}…, via private link)`);
  assert.equal(name.includes("machine.example"), false);
  // Without a route, the checked name as before.
  installStorage(t);
  const plain = await acceptInvite(
    client,
    parseInviteMessage(fence({ v: 1, url: URL, token: TOKEN })),
  );
  assert.equal(plain.name, "machine.example");
});
