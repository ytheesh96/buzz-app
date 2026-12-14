// Guest machine invites that carry the machine's iroh route (`routes`).
import { test } from "vitest";
import assert from "node:assert/strict";

import { remoteMachinesSnapshot } from "../../features/agents/remote-machines";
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
