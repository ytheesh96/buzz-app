// Share access (Buzz's dialog on the agent profile): whom a self-hosted agent answers (buzz-host respondTo).
import { test } from "vitest";
import assert from "node:assert/strict";

import {
  HOST_NOTE,
  SAVE_NOTE,
  accessFromSettings,
  createShareAccess,
  shareParams,
} from "./share.js";

const OWNER = "a".repeat(64);
const AGENT = "e".repeat(64);
const ALEX = "1".repeat(64);
const BEA = "2".repeat(64);
const CLEO = "3".repeat(64);

test("shareParams", () => {
  assert.deepEqual(shareParams(AGENT, "anyone", [ALEX]), {
    pubkey: AGENT,
    respondTo: "anyone",
    respondToAllowlist: [],
  });
  assert.deepEqual(
    shareParams(
      AGENT,
      "allowlist",
      [ALEX, ALEX.toUpperCase(), OWNER, AGENT, "bad"],
      { owner: OWNER, agent: AGENT },
    ),
    {
      pubkey: AGENT,
      respondTo: "allowlist",
      respondToAllowlist: [ALEX],
    },
  );
  // Nobody picked: owner-only.
  assert.deepEqual(
    shareParams(AGENT, "allowlist", [OWNER], { owner: OWNER, agent: AGENT }),
    {
      pubkey: AGENT,
      respondTo: "owner-only",
      respondToAllowlist: [],
    },
  );
  // ...unless the agent was on "Me and my agents", which the dialog can't show: kept.
  assert.deepEqual(
    shareParams(AGENT, "allowlist", [], {
      owner: OWNER,
      agent: AGENT,
      previous: "owner-agents",
    }),
    {
      pubkey: AGENT,
      respondTo: "owner-agents",
      respondToAllowlist: [],
    },
  );
});

test("shareAccess: saving Private on an owner-agents agent keeps owner-agents", async () => {
  let settings = {
    respondTo: "owner-agents",
    respondToAllowlist: [],
    runner: "host",
  };
  const client = {
    async call(method, params) {
      if (method === "settings.get") return settings;
      settings = { ...settings, ...params };
      return {};
    },
  };
  const { shareAccess } = createShareAccess({ client });
  await shareAccess.write(
    { pubkey: AGENT, owner: OWNER },
    { access: "people", people: [] },
  );
  assert.equal(settings.respondTo, "owner-agents");
  await shareAccess.write(
    { pubkey: AGENT, owner: OWNER },
    { access: "people", people: [ALEX] },
  );
  assert.equal(settings.respondTo, "allowlist");
});

test("accessFromSettings maps respondTo to Buzz's access and people", () => {
  assert.deepEqual(
    accessFromSettings({ respondTo: "owner-only", runner: "docker" }),
    { access: "people", people: [] },
  );
  assert.deepEqual(
    accessFromSettings({
      respondTo: "allowlist",
      respondToAllowlist: [ALEX.toUpperCase(), BEA],
      runner: "docker",
    }),
    {
      access: "people",
      people: [ALEX, BEA],
    },
  );
  // A host agent carries the note; an allowlist left over under anyone is not shown.
  assert.deepEqual(
    accessFromSettings({ respondTo: "anyone", respondToAllowlist: [ALEX] }),
    { access: "anyone", people: [], notice: HOST_NOTE },
  );
});

test("shareAccess reads and writes through buzz-host settings", async () => {
  const calls = [];
  let settings = {
    respondTo: "owner-only",
    respondToAllowlist: [],
    runner: "host",
  };
  const client = {
    async call(method, params, options) {
      calls.push({ method, params, signal: options?.signal });
      if (method === "settings.get") return settings;
      settings = { ...settings, ...params };
      return {};
    },
  };
  const { shareAccess, onShared } = createShareAccess({ client });
  const shared = [];
  const stop = onShared((params) => shared.push(params.respondTo));
  const agent = { pubkey: AGENT, owner: OWNER };
  assert.equal(shareAccess.saveNote, SAVE_NOTE);
  const signal = new AbortController().signal;
  assert.deepEqual(await shareAccess.read(agent, signal), {
    access: "people",
    people: [],
    notice: HOST_NOTE,
  });
  assert.equal(calls[0].signal, signal);

  await shareAccess.write(agent, { access: "people", people: [ALEX, OWNER] });
  assert.deepEqual(calls.at(-1), {
    method: "settings.set",
    params: {
      pubkey: AGENT,
      respondTo: "allowlist",
      respondToAllowlist: [ALEX],
    },
    signal: undefined,
  });
  assert.deepEqual((await shareAccess.read(agent, signal)).people, [ALEX]);

  // Private with no one added is owner-only; Community is anyone.
  await shareAccess.write(agent, { access: "people", people: [] });
  assert.equal(calls.at(-1).params.respondTo, "owner-only");
  await shareAccess.write(agent, { access: "anyone", people: [ALEX] });
  assert.deepEqual(calls.at(-1).params, {
    pubkey: AGENT,
    respondTo: "anyone",
    respondToAllowlist: [],
  });
  assert.deepEqual(
    shared,
    ["allowlist", "owner-only", "anyone"],
    "an open Settings tab hears of each save",
  );
  stop();
  await shareAccess.write(agent, { access: "people", people: [ALEX] });
  assert.equal(shared.length, 3);
});

/** Share access opened on an agent whose machine keeps what is saved. */
async function openedShare(people) {
  const host = { respondTo: "allowlist", respondToAllowlist: people };
  const sent = [];
  const answer = { lost: false };
  const client = {
    async call(method, params) {
      if (method === "settings.get") return structuredClone(host);
      sent.push(params);
      Object.assign(host, params);
      if (answer.lost) throw new Error("connection closed");
      return {};
    },
  };
  const { shareAccess } = createShareAccess({ client });
  const agent = { pubkey: AGENT, owner: OWNER };
  await shareAccess.read(agent);
  return {
    host,
    sent,
    answer,
    save: (next) => shareAccess.write(agent, { access: "people", ...next }),
  };
}

test("shareAccess: a list changed elsewhere since it was shown is not replaced", async () => {
  const window = await openedShare([ALEX, BEA]);
  window.host.respondToAllowlist = [ALEX];
  await assert.rejects(
    window.save({ people: [ALEX, BEA, CLEO] }),
    /changed somewhere else/,
  );
  // Trying again doesn't get past it.
  await assert.rejects(
    window.save({ access: "anyone" }),
    /changed somewhere else/,
  );
  assert.deepEqual(window.sent, []);
  assert.deepEqual(window.host.respondToAllowlist, [ALEX]);
});

test("shareAccess: a list that is still the one shown is saved", async () => {
  const window = await openedShare([ALEX, BEA]);
  // Not a change to who can talk to it.
  window.host.respondToAllowlist = [BEA, ALEX];
  window.host.runner = "docker";
  await window.save({ people: [ALEX, CLEO] });
  assert.equal(window.sent.length, 1);
  assert.deepEqual(window.host.respondToAllowlist, [ALEX, CLEO]);
});

test("shareAccess: the same window saves again, but not over a later change", async () => {
  const window = await openedShare([ALEX]);
  await window.save({ people: [ALEX, BEA] });
  await window.save({ people: [BEA] });
  assert.deepEqual(window.host.respondToAllowlist, [BEA]);
  window.host.respondToAllowlist = [];
  window.host.respondTo = "owner-only";
  await assert.rejects(
    window.save({ people: [BEA, CLEO] }),
    /changed somewhere else/,
  );
  assert.equal(window.host.respondTo, "owner-only");
  assert.equal(window.sent.length, 2);
});

test("shareAccess: a save whose answer got lost can be sent again", async () => {
  const window = await openedShare([ALEX, BEA]);
  window.answer.lost = true;
  await assert.rejects(window.save({ people: [ALEX] }), /connection closed/);
  window.answer.lost = false;
  await window.save({ people: [ALEX] });
  assert.equal(window.sent.length, 2);
  assert.deepEqual(window.host.respondToAllowlist, [ALEX]);
});
