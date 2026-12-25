// Unit tests for the plugins' modules.
import { test, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONCURRENCY,
  EMPTY,
  applyGuestConstraints,
  applyRespondToChange,
  applyRunnerChange,
  asConfig,
  accessOptions,
  accessPatch,
  isSelfHostedAgent,
  parseAllowlistText,
  parseInviteInput,
} from "./config.js";
import {
  ACTIVE_MACHINE_KEY,
  LEGACY_TOKEN_KEY as TOKEN_KEY,
  LEGACY_URL_KEY as URL_KEY,
  REMOTE_AGENT_HOSTS_KEY as AGENT_HOSTS_KEY,
  REMOTE_MACHINES_CHANGED as MACHINES_CHANGED_EVENT,
  REMOTE_MACHINES_KEY as MACHINES_KEY,
  activeMachineIdSnapshot,
} from "../../features/agents/remote-machines";
import { resetIrohTunnelCache } from "../../features/agents/iroh-tunnel";
import {
  groupByProvider,
  modelChoices,
  profileOptions,
  providerOf,
} from "./ui.js";
import { buildTurns, parseFrame, promptRequest } from "./activity.js";
import { createDesktop, previewKeys } from "../viewport/desktop.js";
import { attentionTabFactory } from "./attention.js";
import {
  INVITE_STATE_KEY,
  acceptInvite,
  extractHost,
  getInviteDecision,
  isAlreadyConfigured,
  isInviteForViewer,
  isOneToOneDm,
  parseInviteMessage,
  setInviteDecision,
  subscribeInviteDecisions,
} from "./invite.js";
import { formatInviteMessage, sendInviteDm } from "./invite-send.js";
import { pluginSource } from "./test-helpers.mjs";
import * as selfHostedAgents from "./index.js";
import * as viewport from "../viewport/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Apply a consumer plugin with Self-hosted Agents' `buzzHostClient` service available. */
function applyWithSharedClient(mod, ctx) {
  const buzzHostClient = Object.freeze({
    call: async () => ({}),
    snapshot: () => ({
      status: "idle",
      url: "",
      machineId: "default",
      epoch: 0,
      session: null,
    }),
    sessionFor: () => null,
    machineFor: () => undefined,
    urlForAgent: () => "",
    resolveUrlsForAgent: async () => [],
    listMachines: () => [],
    subscribe: () => () => {},
    reconnect: async () => {},
  });
  mod.apply({ ...ctx, inject: (_deps, cb) => cb({ ...ctx, buzzHostClient }) });
}

test("config helpers normalize drafts and recognize self-hosted agents", () => {
  assert.deepEqual(asConfig(undefined), EMPTY);
  assert.deepEqual(asConfig({ runtime: "hermes", profile: "work" }), {
    ...EMPTY,
    runtime: "hermes",
    profile: "work",
    concurrency: DEFAULT_CONCURRENCY,
  });

  assert.equal(isSelfHostedAgent({ type: "omarchy" }), true);
  assert.equal(isSelfHostedAgent({ type: "local.buzz-host/omarchy" }), true);
  assert.equal(isSelfHostedAgent({ type: "remote/omarchy" }), true);
  assert.equal(isSelfHostedAgent({ type: "codex" }), false);
  assert.equal(isSelfHostedAgent({ type: "claude-code" }), false);
  assert.equal(isSelfHostedAgent(undefined), false);
  assert.equal(isSelfHostedAgent(null), false);

  // Runner and respondTo are independent: sharing keeps the host runner, and
  // moving to the host keeps whom the agent answers.
  const shared = applyRespondToChange(
    { ...EMPTY, runtime: "hermes", profile: "work" },
    "anyone",
  );
  assert.equal(shared.runner, "host");
  assert.equal(shared.profile, "work");
  assert.equal(shared.respondTo, "anyone");
  const listed = applyRespondToChange(
    { ...EMPTY, respondTo: "allowlist", respondToAllowlist: ["a".repeat(64)] },
    "owner-only",
  );
  assert.deepEqual(listed.respondToAllowlist, []);

  const sandboxed = applyRunnerChange(shared, "docker");
  assert.equal(sandboxed.runner, "docker");
  assert.equal(
    sandboxed.profile,
    "",
    "host Hermes profiles do not apply in the sandbox",
  );
  assert.equal(sandboxed.respondTo, "anyone");
  const backToHost = applyRunnerChange(sandboxed, "host");
  assert.equal(backToHost.runner, "host");
  assert.equal(backToHost.respondTo, "anyone");
  assert.equal(asConfig({ respondTo: "anyone" }).runner, "host");

  const pk1 = "a".repeat(64);
  const pk2 = "b".repeat(64);
  assert.deepEqual(parseAllowlistText(`${pk1.toUpperCase()}, ${pk2}\n${pk1}`), [
    pk1,
    pk2,
  ]);

  // 1-paste invite URL parsing
  assert.deepEqual(parseInviteInput("wss://buzz.example.net:8447"), {
    url: "wss://buzz.example.net:8447",
    token: undefined,
  });
  assert.deepEqual(
    parseInviteInput("wss://buzz.example.net/_buzz-host#token=bhg_abc123"),
    {
      url: "wss://buzz.example.net/_buzz-host",
      token: "bhg_abc123",
    },
  );
  assert.deepEqual(parseInviteInput("wss://example.com/_buzz-host#foo=bar"), {
    url: "wss://example.com/_buzz-host#foo=bar",
    token: undefined,
  });
  // Admin pairing URL (bha_) for a token-only host behind any wss:// tunnel.
  const adminToken = `bha_${"c".repeat(48)}`;
  assert.deepEqual(
    parseInviteInput(`wss://my-host.share.zrok.io/#token=${adminToken}`),
    {
      url: "wss://my-host.share.zrok.io/",
      token: adminToken,
    },
  );

  // Guest UI constraints enforce docker runner, runtime allowlist, and concurrency cap
  const guestInfo = {
    role: "guest",
    limits: {
      maxAgents: 2,
      maxConcurrency: 2,
      // Made while hosts still ran Codex.
      allowedRuntimes: ["codex", "hermes", "claude"],
    },
  };
  const constrained = applyGuestConstraints(
    {
      ...EMPTY,
      runtime: "antigravity",
      model: "o3",
      profile: "work",
      concurrency: 8,
      runner: "host",
      respondTo: "anyone",
    },
    guestInfo,
  );
  assert.equal(constrained.runner, "docker");
  assert.equal(constrained.profile, "");
  assert.equal(constrained.runtime, "hermes");
  assert.equal(constrained.model, "");
  assert.equal(constrained.concurrency, 2);
  assert.equal(constrained.respondTo, "anyone");

  // Trusted guest (allowHostDesktop) may use the host runner, shared or not
  const trustedGuestInfo = {
    role: "guest",
    limits: {
      maxAgents: 2,
      maxConcurrency: 2,
      allowedRuntimes: ["hermes", "claude"],
      allowHostDesktop: true,
    },
  };
  const trustedOwnerOnly = applyGuestConstraints(
    {
      ...EMPTY,
      runtime: "claude",
      profile: "work",
      concurrency: 4,
      runner: "host",
      respondTo: "owner-only",
    },
    trustedGuestInfo,
  );
  assert.equal(trustedOwnerOnly.runner, "host");
  assert.equal(trustedOwnerOnly.profile, "");
  assert.equal(trustedOwnerOnly.concurrency, 2);

  const trustedShared = applyGuestConstraints(
    {
      ...EMPTY,
      runtime: "claude",
      concurrency: 2,
      runner: "host",
      respondTo: "anyone",
    },
    trustedGuestInfo,
  );
  assert.equal(trustedShared.runner, "host");
  assert.equal(trustedShared.respondTo, "anyone");

  // Admin draft is unchanged by applyGuestConstraints
  const adminDraft = {
    ...EMPTY,
    runtime: "claude",
    runner: "host",
    concurrency: 8,
  };
  assert.deepEqual(
    applyGuestConstraints(adminDraft, { role: "admin" }),
    adminDraft,
  );
});

test("ui helpers parse Hermes providers, group models, and build profile options", () => {
  assert.equal(providerOf("nous:anthropic/claude-opus"), "nous");
  assert.equal(providerOf("custom:local:llama"), "custom:local");
  assert.equal(providerOf("opus"), undefined);

  const hermesModels = [
    { id: "nous:claude", name: "Nous · Claude" },
    { id: "go:flash", name: "OpenCode Go · Flash" },
    { id: "go:pro", name: "OpenCode Go · Pro" },
  ];
  const groups = groupByProvider(hermesModels);
  assert.deepEqual(
    groups.map((g) => [g.key, g.label, g.models.length]),
    [
      ["nous", "Nous", 1],
      ["go", "OpenCode Go", 2],
    ],
  );
  const grouped = modelChoices(hermesModels);
  assert.equal(grouped.byFamily, true);
  assert.equal(grouped.models.length, 3);

  const flat = modelChoices([
    { id: "default", name: "Default" },
    { id: "opus", name: "Opus" },
  ]);
  assert.deepEqual(flat, {
    byFamily: false,
    models: [{ id: "opus", label: "Opus" }],
  });

  const opts = profileOptions(
    [
      { name: "default", model: "go:flash" },
      { name: "work", model: "nous:opus" },
    ],
    "missing",
  );
  assert.deepEqual(opts, [
    { value: "", label: "Default profile", description: "go:flash" },
    { value: "work", label: "work", description: "nous:opus" },
    { value: "missing", label: "missing", description: "Not on this machine" },
  ]);
});

test("activity helpers parse observer frames and rebuild turns", () => {
  assert.equal(parseFrame({ plaintext: "not json" }), undefined);
  assert.equal(
    promptRequest("Content: first\nTags: []\nContent: second line\nTags: []"),
    "second line",
  );

  const agent = "a".repeat(64);
  const turns = buildTurns(
    [
      {
        agent,
        createdAt: 1000,
        plaintext: JSON.stringify({
          kind: "acp_write",
          turnId: "t1",
          channelId: "ch1",
          timestamp: "2026-11-22T10:00:00Z",
          payload: {
            id: 1,
            method: "session/prompt",
            params: { prompt: [{ text: "Content: hello\nTags: []" }] },
          },
        }),
      },
      {
        agent,
        createdAt: 1001,
        plaintext: JSON.stringify({
          kind: "acp_read",
          turnId: "t1",
          channelId: "ch1",
          payload: {
            method: "session/update",
            params: {
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "c1",
                title: "Read file",
                status: "completed",
                kind: "read",
              },
            },
          },
        }),
      },
      {
        agent,
        createdAt: 1002,
        plaintext: JSON.stringify({
          kind: "acp_read",
          turnId: "t1",
          channelId: "ch1",
          payload: {
            method: "session/update",
            params: {
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "hi!" },
              },
            },
          },
        }),
      },
      {
        agent,
        createdAt: 1003,
        plaintext: JSON.stringify({
          kind: "acp_read",
          turnId: "t1",
          channelId: "ch1",
          payload: { id: 1, result: { stopReason: "end_turn" } },
        }),
      },
      {
        agent: "b".repeat(64),
        createdAt: 1004,
        plaintext: JSON.stringify({
          kind: "turn_completed",
          turnId: "other",
          channelId: "ch1",
        }),
      },
    ],
    agent,
  );
  assert.equal(turns.length, 1);
  assert.equal(turns[0].request, "hello");
  assert.equal(turns[0].reply, "hi!");
  assert.equal(turns[0].outcome, "end_turn");
  assert.equal(turns[0].tools.get("c1").title, "Read file");
});

test("desktop previewKeys picks latest turn per desktop agent for the triggering message", () => {
  const agents = new Set(["ag1"]);
  const snap = {
    turns: [
      {
        agent: "ag1",
        channelId: "c1",
        turnId: "t1",
        state: "done",
        timestamp: 10,
        triggeringEventIds: ["m1"],
      },
      {
        agent: "ag1",
        channelId: "c1",
        turnId: "t2",
        state: "working",
        timestamp: 20,
        triggeringEventIds: ["m1"],
        threadRootId: "r1",
      },
      {
        agent: "ag2",
        channelId: "c1",
        turnId: "t3",
        state: "working",
        timestamp: 30,
        triggeringEventIds: ["m1"],
      },
    ],
  };
  assert.equal(previewKeys(snap, "c1", "m1", agents), "ag1 t2 live r1");
  assert.equal(previewKeys(snap, "c1", "m2", agents), "");
});

test("attentionTabFactory takes only Buzz's version-1 attentionTab provider", () => {
  const factory = { version: 1, create: () => () => null };
  assert.equal(
    attentionTabFactory({
      reflect: {
        get: (name) => (name === "attentionTab" ? factory : undefined),
      },
    }),
    factory,
  );
  assert.equal(
    attentionTabFactory({
      reflect: { get: () => ({ version: 2, create: () => null }) },
    }),
    undefined,
  );
  assert.equal(
    attentionTabFactory({ reflect: { get: () => undefined } }),
    undefined,
  );
  assert.equal(attentionTabFactory({}), undefined);
  assert.equal(
    attentionTabFactory({
      reflect: {
        get: () => {
          throw new Error("no such service");
        },
      },
    }),
    undefined,
  );
});

test("Self-hosted Agents: its exports and what it registers", () => {
  const mod = selfHostedAgents;
  assert.deepEqual(mod.inject, [
    "react",
    "agents",
    "settingsCards",
    "navigation",
  ]);
  assert.equal(typeof mod.catalogKey, "function");
  assert.equal(typeof mod.catalogParams, "function");
  assert.equal(typeof mod.composerModels, "function");
  const cleanups = [];
  const registered = {
    types: [],
    tabs: [],
    cards: [],
    messages: [],
    overlays: [],
    provided: [],
  };
  try {
    mod.apply({
      react: { createElement: () => null },
      effect: (fn) => cleanups.push(fn()),
      provide: (name, value) => registered.provided.push({ name, value }),
      agents: {
        register: (t) => registered.types.push(t),
        registerTab: (t) => registered.tabs.push(t),
      },
      settingsCards: { register: (c) => registered.cards.push(c) },
      navigation: { open: async () => ({ status: "opened" }) },
      inject: (deps, cb) => {
        if (deps.includes("conversation")) {
          cb({
            conversation: {
              registerMessage: (m) => registered.messages.push(m),
            },
          });
        }
        if (deps.includes("pages")) {
          cb({
            pages: { registerOverlay: (o) => registered.overlays.push(o) },
          });
        }
      },
    });
    assert.deepEqual(
      registered.types.map((t) => t.id),
      ["omarchy"],
    );
    assert.equal(registered.types[0].title, "Your machines");
    assert.deepEqual(
      registered.types[0].tabs.map((t) => t.id),
      ["activity", "settings"],
    );
    assert.equal(typeof registered.types[0].shareAccess?.read, "function");
    assert.deepEqual(
      registered.tabs.map((t) => t.id),
      ["catalog-sync", "attention"],
    );
    // Buzz's own Attention tab, only for self-hosted agents and only where
    // Buzz's Attention plugin offers it; this ctx has none.
    const attentionTab = registered.tabs[1];
    assert.equal(attentionTab.title, "Attention");
    assert.equal(attentionTab.when({ type: "omarchy" }), false);
    // Machines live on Buzz's Machines page; the type carries the sharing adapter.
    assert.deepEqual(registered.cards, []);
    assert.equal(typeof registered.types[0].machineSharing?.read, "function");
    assert.deepEqual(
      registered.provided.map((p) => p.name),
      ["buzzHostClient"],
    );
    assert.deepEqual(
      registered.messages.map((m) => m.id),
      ["guest-invite"],
    );
    assert.deepEqual(
      registered.overlays.map((o) => o.id),
      ["guest-invite"],
    );
  } finally {
    for (const fn of cleanups) fn?.();
  }
});

test("DM guest invite helpers format, parse, validate, persist decisions, send DM, and roll back failed accept", async (t) => {
  const storage = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  t.onTestFinished(() => {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  });

  const owner = "a".repeat(64);
  const sender = "b".repeat(64);
  const token = `bhg_${"1".repeat(48)}`;
  const url = "wss://host.example/_buzz-host";

  // DM guest invites stay strictly bhg_: an admin token is never formatted
  // into, or accepted from, a guest invite message.
  const adminSecret = `bha_${"1".repeat(48)}`;
  assert.throws(
    () => formatInviteMessage({ url, token: adminSecret }),
    /valid access token/,
  );
  assert.equal(
    parseInviteMessage(
      `\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url, token: adminSecret })}\n\`\`\``,
    ),
    null,
  );

  assert.equal(extractHost(url), "host.example");
  assert.equal(extractHost("http://insecure.example"), "");

  const msg = formatInviteMessage({
    url: `${url}/#token=ignored`,
    token,
    label: "Alex",
    ownerPubkey: owner.toUpperCase(),
  });
  assert.ok(msg.includes("```buzz-host-invite"));
  const parsed = parseInviteMessage(msg);
  assert.deepEqual(parsed, {
    v: 1,
    url,
    token,
    host: "host.example",
    label: "Alex",
    ownerPubkey: owner,
  });

  // Reject malformed, non-wss, bad token, wrong version, or invalid ownerPubkey
  assert.equal(parseInviteMessage("ordinary message"), null);
  assert.equal(parseInviteMessage("```buzz-host-invite\nnot-json\n```"), null);
  assert.equal(
    parseInviteMessage(
      `\`\`\`buzz-host-invite\n${JSON.stringify({ v: 2, url, token })}\n\`\`\``,
    ),
    null,
  );
  assert.equal(
    parseInviteMessage(
      `\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url: "ws://host.example", token })}\n\`\`\``,
    ),
    null,
  );
  assert.equal(
    parseInviteMessage(
      `\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url, token: "bad" })}\n\`\`\``,
    ),
    null,
  );
  assert.equal(
    parseInviteMessage(
      `\`\`\`buzz-host-invite\n${JSON.stringify({ v: 1, url, token, ownerPubkey: "short" })}\n\`\`\``,
    ),
    null,
  );

  // 1:1 DM gate & viewer matching
  assert.equal(
    isOneToOneDm({ channelType: "dm", participants: [sender] }),
    true,
  );
  assert.equal(
    isOneToOneDm({ channelType: "dm", participants: [sender, "c".repeat(64)] }),
    false,
  );
  assert.equal(
    isOneToOneDm({ channelType: "dm", archived: true, participants: [sender] }),
    false,
  );
  assert.equal(
    isOneToOneDm({ channelType: "stream", participants: [sender] }),
    false,
  );

  assert.equal(isInviteForViewer(parsed, owner, sender), true);
  assert.equal(isInviteForViewer(parsed, sender, sender), false);
  assert.equal(isInviteForViewer(parsed, "c".repeat(64), sender), false);
  const unbound = parseInviteMessage(formatInviteMessage({ url, token }));
  assert.equal(isInviteForViewer(unbound, "c".repeat(64), sender), true);

  const saved = (u, t) => [
    { id: "other", url: "wss://mine.example", token: "", routes: [] },
    { id: "m", url: u, token: t, routes: [{ type: "wss", url: u }] },
  ];
  assert.equal(
    isAlreadyConfigured(parsed, saved(`${url}/`, token)),
    true,
    "any saved machine, not just the one in use",
  );
  assert.equal(
    isAlreadyConfigured(parsed, saved(url, `bhg_${"2".repeat(48)}`)),
    false,
  );

  // Decision persistence + listener
  let ticks = 0;
  const unsub = subscribeInviteDecisions(() => {
    ticks++;
  });
  assert.equal(getInviteDecision("m1"), undefined);
  setInviteDecision("m1", "declined");
  assert.equal(getInviteDecision("m1"), "declined");
  assert.equal(ticks, 1);
  assert.ok(storage.has(INVITE_STATE_KEY));
  unsub();

  // sendInviteDm opens 1:1 DM, sends message, and awaits delivery
  const sent = [];
  const dmRes = await sendInviteDm(
    {
      directMessages: {
        open: async (keys) => {
          sent.push(["open", keys]);
          return "dm-123";
        },
        delivered: async (id, ch) => {
          sent.push(["delivered", id, ch]);
        },
      },
      messages: {
        send: (ch, text) => {
          sent.push(["send", ch, text]);
          return "evt-999";
        },
      },
    },
    owner,
    msg,
  );
  assert.deepEqual(dmRes, { channelId: "dm-123", eventId: "evt-999" });
  assert.deepEqual(sent, [
    ["open", [owner]],
    ["send", "dm-123", msg],
    ["delivered", "evt-999", "dm-123"],
  ]);

  // ---- acceptInvite ----
  const read = () => JSON.parse(storage.get(MACHINES_KEY));
  const tried = [];
  const okClient = {
    tryMachine: async (m) => {
      tried.push([m.url, m.token]);
      return {
        role: "guest",
        label: "Alex",
        host: "box",
        machineId: "uuid-1",
        platform: "linux",
      };
    },
    reconnect: async (id) => tried.push(["reconnect", id]),
  };
  const failClient = {
    ...okClient,
    tryMachine: async () => {
      throw new Error("Invalid guest token");
    },
  };
  const events = [];
  globalThis.window = { dispatchEvent: (e) => events.push(e.type) };
  try {
    // The user's own machine, saved and in use.
    const own = {
      id: "m_own",
      name: "Mine",
      url: "wss://mine.example",
      token: `bha_${"7".repeat(48)}`,
      routes: [{ type: "wss", url: "wss://mine.example" }],
      source: "manual",
      lastSeen: 5,
    };
    const second = {
      ...own,
      id: "m_two",
      name: "Two",
      url: "wss://two.example",
      routes: [{ type: "wss", url: "wss://two.example" }],
    };
    const reset = () => {
      storage.clear();
      storage.set(MACHINES_KEY, JSON.stringify([own, second]));
      storage.set(ACTIVE_MACHINE_KEY, "m_two");
      storage.set(URL_KEY, second.url);
      storage.set(TOKEN_KEY, second.token);
      events.length = tried.length = 0;
    };
    reset();
    const before = [...storage];
    await assert.rejects(
      () => acceptInvite(failClient, parsed, "m3"),
      /Invalid guest token/,
    );
    assert.deepEqual([...storage], before, "a failed accept leaves no trace");
    assert.deepEqual(events, []);
    assert.equal(getInviteDecision("m3"), undefined);

    const accepted = await acceptInvite(okClient, parsed, "m2");
    assert.equal(accepted.hello.label, "Alex");
    assert.deepEqual(
      tried,
      [[url, token]],
      "verified against the invited machine",
    );
    const [a, b, added, ...rest] = read();
    assert.deepEqual(
      [a, b, rest],
      [own, second, []],
      "the other machines are untouched",
    );
    assert.match(added.id, /^m_/);
    assert.deepEqual(
      { ...added, id: "" },
      {
        id: "",
        name: "Host",
        url,
        token,
        routes: [{ type: "wss", url }],
        source: "manual",
        role: "guest",
        machineId: "uuid-1",
        host: "box",
        platform: "linux",
      },
    );
    assert.equal(activeMachineIdSnapshot(), "m_two");
    assert.deepEqual(
      [storage.get(URL_KEY), storage.get(TOKEN_KEY)],
      [second.url, second.token],
      "the legacy keys still name the machine in use",
    );
    assert.deepEqual(events, [MACHINES_CHANGED_EVENT], "Buzz's store is told");
    assert.equal(getInviteDecision("m2"), "accepted");
    assert.equal(isAlreadyConfigured(parsed), true);

    // Reconnect: the same machine, not a second copy.
    await acceptInvite(okClient, parsed, "m2");
    assert.equal(read().length, 3);
    assert.deepEqual(tried.at(-1), ["reconnect", added.id]);

    // A newer invite to the same machine replaces the old guest access.
    const renewed = { ...parsed, token: `bhg_${"3".repeat(48)}` };
    await acceptInvite(okClient, renewed, "m4");
    assert.deepEqual(
      read().map((m) => [m.id, m.token]),
      [
        [own.id, own.token],
        [second.id, second.token],
        [added.id, renewed.token],
      ],
    );

    // …but never the user's own access to a machine at that address.
    reset();
    await acceptInvite(okClient, { ...parsed, url: own.url }, "m5");
    assert.deepEqual(read().slice(0, 2), [own, second]);
    assert.equal(read().length, 3);

    // A first machine, with nothing saved; and one saved before Buzz had a registry.
    storage.clear();
    await acceptInvite(okClient, parsed, "m6");
    assert.deepEqual(
      read().map((m) => m.url),
      [url],
    );
    assert.deepEqual(
      [storage.get(URL_KEY), storage.get(TOKEN_KEY)],
      [url, token],
    );
    storage.clear();
    storage.set(URL_KEY, "wss://old-box.example");
    await acceptInvite(okClient, parsed, "m7");
    assert.deepEqual(
      read().map((m) => [m.id === "default", m.name, m.url]),
      [
        [true, "Old Box", "wss://old-box.example"],
        [false, "Host", url],
      ],
    );
    assert.equal(storage.get(URL_KEY), "wss://old-box.example");
  } finally {
    delete globalThis.window;
  }
});

test("Settings access: a save of anything else leaves Share access's people alone", () => {
  const people = ["a".repeat(64), "b".repeat(64)];
  const loaded = { respondTo: "allowlist", respondToAllowlist: people };
  assert.deepEqual(
    accessPatch({ ...loaded, concurrency: 8 }, loaded),
    {},
    "nothing to send",
  );
  assert.deepEqual(
    accessPatch({ respondTo: "owner-agents" }, { respondTo: "owner-agents" }),
    {},
    "Me and my agents too",
  );
  assert.deepEqual(
    accessPatch(
      { respondTo: "owner-agents", respondToAllowlist: people },
      loaded,
    ),
    { respondTo: "owner-agents", respondToAllowlist: [] },
  );
  const values = (...args) => accessOptions(...args).map((o) => o.value);
  assert.deepEqual(
    values([], "owner-only"),
    ["owner-only", "owner-agents", "anyone"],
    "people are picked in Share access",
  );
  assert.deepEqual(
    values(people, "owner-only"),
    ["owner-only", "owner-agents", "allowlist", "anyone"],
    "saved people can be picked again",
  );
  assert.equal(
    accessOptions(people).find((o) => o.value === "allowlist").label,
    "2 people you added",
  );
  assert.ok(
    values([], "allowlist").includes("allowlist"),
    "what is saved always shows",
  );
});

// A React stand-in that renders a component once and returns its element tree.
function shimReact() {
  return {
    Fragment: "Fragment",
    createElement: (type, props, ...children) => ({
      type,
      props: { ...props, children },
    }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useRef: (current) => ({ current }),
    useMemo: (make) => make(),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    // One value per context, set by the test.
    createContext: (value) => ({ Provider: "Provider", value }),
    useContext: (context) => context.value,
  };
}
const paneContent = (aside) => {
  // The pane is wrapped in the "inside the popup" provider.
  assert.equal(aside.content.type, "Provider");
  assert.equal(aside.content.props.value, true);
  return aside.content.props.children[0];
};

function findElement(node, match) {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (match(node)) return node;
  for (const value of Object.values(node.props ?? {})) {
    const found = findElement(value, match);
    if (found) return found;
  }
  return undefined;
}

test("desktop popup: the side pane posts into the turn's own scope, or the owner's DM", async (t) => {
  const pk = "a".repeat(64);
  const viewer = "b".repeat(64);
  const stub = {
    setAttribute() {},
    style: {},
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    remove() {},
  };
  const hadDocument = "document" in globalThis;
  globalThis.document ??= { createElement: () => ({ ...stub }) };
  t.onTestFinished(() => {
    if (!hadDocument) delete globalThis.document;
  });
  const React = shimReact();
  const Chat = () => null;
  const ReviewViewer = () => null;
  const session = {
    viewer,
    agentActivity: {
      subscribe: () => () => {},
      snapshot: () => ({
        turns: [{ agent: pk, turnId: "turn", state: "working" }],
      }),
    },
    channels: {
      list: () => ({
        channels: [
          // A DM's participants are its other members.
          {
            id: "group",
            channelType: "dm",
            participants: [pk, "c".repeat(64)],
          },
          { id: "dm", name: "Agent", channelType: "dm", participants: [pk] },
        ],
      }),
    },
  };
  const calls = [];
  const desktop = createDesktop({
    React,
    client: {
      call: async (method, params) => {
        calls.push([method, params]);
        return {};
      },
    },
    ctx: {
      effect: () => {},
      conversation: { ui: { Chat, ReviewViewer } },
      reflect: {
        get: (name) =>
          name === "relay"
            ? { snapshot: () => ({ session, scope: "s" }) }
            : undefined,
      },
    },
    uiKit: { h: React.createElement, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  const render = () => {
    const popup = desktop.DesktopPopupHost();
    return popup?.type(popup.props);
  };
  desktop.setOverlayHost();
  assert.equal(desktop.DesktopPopupHost(), null);

  // From a turn in a thread: the pane is that thread, with Stop.
  desktop.openDesktop(pk.toUpperCase(), {
    turn: { channelId: "chan", threadRootId: "root", turnId: "turn" },
  });
  let shown = render();
  assert.equal(shown.type, ReviewViewer);
  const chat = paneContent(shown.props.aside);
  assert.deepEqual(
    [chat.type, chat.props.channelId, chat.props.threadRootId],
    [Chat, "chan", "root"],
  );
  // Each menu item is named for what it stops: a bare "Stop" beside "Take
  // over" read as stopping the desktop.
  const menuItem = (label) =>
    findElement(
      shown.props.actions,
      (n) =>
        n.props?.onClick && findElement(n, (row) => row.props?.label === label),
    );
  const stopTurn = menuItem("Stop turn");
  assert.ok(stopTurn);
  await stopTurn.props.onClick();
  assert.deepEqual(calls.at(-1), [
    "interrupt",
    { pubkey: pk, channelId: "chan", threadRootId: "root", turnId: "turn" },
  ]);
  const stopDesktop = menuItem("Stop desktop");
  assert.ok(stopDesktop);
  await stopDesktop.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.at(-1), ["desktop.stop", { pubkey: pk }]);
  // Stopping the desktop closes its popup.
  assert.equal(desktop.DesktopPopupHost(), null);

  // From a Solo chat's top-level turn: the pane posts at the top level.
  desktop.openDesktop(pk, { turn: { channelId: "solo", threadRootId: "" } });
  shown = render();
  assert.equal(paneContent(shown.props.aside).props.channelId, "solo");
  assert.equal(paneContent(shown.props.aside).props.threadRootId, undefined);

  // From the Desktop tab: no turn, so the owner's one-to-one DM and no
  // Stop turn, but Stop desktop.
  desktop.openDesktop(pk);
  shown = render();
  assert.ok(menuItem("Stop desktop"));
  assert.equal(paneContent(shown.props.aside).props.channelId, "dm");
  assert.equal(paneContent(shown.props.aside).props.threadRootId, undefined);
  assert.equal(menuItem("Stop turn"), undefined);

  desktop.closeDesktop();
  assert.equal(desktop.DesktopPopupHost(), null);

  // Opens in the app's popup, never monitor-wide requestFullscreen.
  const desktopSrc = pluginSource("viewport");
  assert.equal(
    /requestFullscreen|exitFullscreen|fullscreenchange/.test(desktopSrc),
    false,
  );
});

test("desktop: card dot, Open desktop action, old links and the preview inside the popup", async () => {
  const pk = "a".repeat(64);
  const other = "c".repeat(64);
  const React = shimReact();
  let calls = 0;
  const desktop = createDesktop({
    React,
    client: {
      call: async (method) => {
        assert.equal(method, "list");
        calls++;
        return {
          agents: [
            {
              pubkey: pk.toUpperCase(),
              name: "Desk",
              desktop: true,
              desktopRunning: true,
              desktopLease: { holder: "agent" },
            },
            {
              pubkey: other,
              name: "Idle",
              desktop: true,
              desktopRunning: false,
            },
            { pubkey: "d".repeat(64), name: "None", desktop: false },
          ],
        };
      },
    },
    ctx: { effect: () => {} },
    uiKit: { h: React.createElement, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  // Before the list arrives nothing applies; subscribing loads it.
  assert.equal(desktop.hasDesktop({ pubkey: pk }), false);
  let changed = 0;
  const unsubscribe = desktop.subscribeDesktopAgents(() => changed++);
  await new Promise((r) => setImmediate(r));
  unsubscribe();
  assert.deepEqual([calls, changed], [1, 1]);
  assert.equal(desktop.hasDesktop({ pubkey: pk }), true);
  assert.equal(desktop.hasDesktop({ pubkey: other }), true);
  assert.equal(desktop.hasDesktop({ pubkey: "d".repeat(64) }), false);

  // The dot shows only while the desktop runs.
  const dot = desktop.DesktopStatusDot({ agent: { pubkey: pk } });
  assert.equal(dot.props["data-buzz-host-desktop-dot"], "live");
  assert.equal(dot.props["aria-label"], "Its desktop is running");
  assert.equal(desktop.DesktopStatusDot({ agent: { pubkey: other } }), null);

  // Inside the popup's own side pane the preview draws nothing.
  const contexts = [];
  const R = {
    ...React,
    createContext: (value) =>
      contexts[contexts.push({ Provider: "Provider", value }) - 1],
  };
  const inPane = createDesktop({
    React: R,
    client: { call: async () => ({ agents: [] }) },
    ctx: { effect: () => {} },
    uiKit: { h: R.createElement, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  const props = { session: {}, channelId: "c", message: { id: "m" } };
  assert.notEqual(inPane.DesktopPreview(props), null);
  contexts[0].value = true;
  assert.equal(inPane.DesktopPreview(props), null);

  // An old Viewport link opens the popup for its agent and goes back.
  for (const [params, opens] of [
    [
      { pubkey: pk.toUpperCase(), take: "1" },
      { pubkey: pk, take: true },
    ],
    [{}, null],
  ]) {
    const effects = [];
    const R = { ...React, useEffect: (fn) => effects.push(fn) };
    let backs = 0;
    const d = createDesktop({
      React: R,
      client: { call: async () => ({ agents: [] }) },
      ctx: { effect: () => {}, navigation: { back: () => backs++ } },
      uiKit: { h: R.createElement, Note: () => null },
      Btn: () => null,
      Icon: () => null,
    });
    d.setOverlayHost();
    d.ForwardPage({
      navigation: {
        entryId: "e",
        target: { kind: "page", route: { version: 1, params } },
      },
    });
    for (const fn of effects) fn();
    const shown = d.DesktopPopupHost();
    assert.deepEqual(
      shown && { pubkey: shown.props.pubkey, take: shown.props.take },
      opens,
    );
    assert.equal(backs, 1);
  }
});

test("Viewport: its exports and what it registers", () => {
  assert.deepEqual(viewport.inject, [
    "react",
    "agents",
    "conversation",
    "pages",
    "navigation",
  ]);
  assert.equal(typeof viewport.previewKeys, "function");

  for (const [bundled, cardHooks] of [
    [true, true],
    [true, false],
    [false, true],
  ]) {
    const mod = viewport;
    const cleanups = [];
    const registered = {
      tabs: [],
      accessories: [],
      pages: [],
      overlays: [],
      actions: [],
      statuses: [],
    };
    try {
      applyWithSharedClient(mod, {
        react: { createElement: () => null },
        pluginOwner: { id: "local.buzz-host.viewport" },
        effect: (fn) => cleanups.push(fn()),
        navigation: { back() {} },
        agents: {
          registerTab: (t) => registered.tabs.push(t),
          ...(cardHooks && {
            registerAction: (a) => registered.actions.push(a),
            registerCardStatus: (c) => registered.statuses.push(c),
          }),
        },
        conversation: {
          registerAccessory: (a) => registered.accessories.push(a),
        },
        pages: {
          register: (p) => registered.pages.push(p),
          registerOverlay: (o) => {
            if (!bundled)
              throw new Error(
                "App overlays are available only to bundled plugins",
              );
            registered.overlays.push(o);
          },
        },
      });
      // No Viewport page: only a hidden page under its old id that forwards
      // old links to the popup.
      assert.deepEqual(
        registered.pages.map((p) => [p.id, p.hidden, p.primary, p.placement]),
        [["desktops", true, undefined, undefined]],
      );
      const route = registered.pages[0].route;
      assert.equal(route.version, 1);
      assert.equal(
        route.validate({ pubkey: "A".repeat(64), take: true }),
        true,
      );
      assert.equal(route.validate({}), true);
      assert.equal(route.validate({ take: true }), false);
      assert.equal(route.validate({ pubkey: "nope" }), false);
      assert.equal(route.validate({ pubkey: "a".repeat(64), other: 1 }), false);
      assert.deepEqual(
        registered.overlays.map((o) => o.id),
        bundled ? ["desktop-popup"] : [],
      );

      // The card action needs the overlay to draw the popup; the dot doesn't.
      assert.deepEqual(
        registered.actions.map((a) => [a.id, a.label]),
        bundled && cardHooks ? [["open-desktop", "Open desktop"]] : [],
      );
      if (registered.actions[0]) {
        assert.equal(
          registered.actions[0].appliesTo({ pubkey: "f".repeat(64) }),
          false,
        );
        assert.equal(typeof registered.actions[0].subscribe, "function");
      }
      assert.deepEqual(
        registered.statuses.map((c) => c.id),
        cardHooks ? ["desktop-live"] : [],
      );

      assert.deepEqual(registered.tabs, [], "no Desktop tab");

      assert.deepEqual(
        registered.accessories.map((a) => a.id),
        ["desktop-preview"],
      );
      assert.equal(registered.accessories[0].title, "Agent desktop preview");
      assert.equal(registered.accessories[0].placement, "response");
    } finally {
      for (const fn of cleanups) fn?.();
    }
  }
});

test("Self-hosted Agents: Attention tab follows Buzz's attentionTab provider", () => {
  const mod = selfHostedAgents;
  const cleanups = [];
  const tabs = [];
  let provider = { version: 1, create: () => () => null };
  try {
    mod.apply({
      react: { createElement: () => null },
      effect: (fn) => cleanups.push(fn()),
      provide: () => {},
      reflect: {
        get: (name) => (name === "attentionTab" ? provider : undefined),
      },
      agents: { register: () => {}, registerTab: (t) => tabs.push(t) },
      settingsCards: { register: () => {} },
      navigation: { open: async () => ({ status: "opened" }) },
    });
    const tab = tabs.find((t) => t.id === "attention");
    assert.ok(tab, "registers the Attention tab");
    assert.equal(tab.title, "Attention");
    assert.equal(tab.when({ type: "omarchy" }), true);
    assert.equal(tab.when({ type: "local.buzz-host/omarchy" }), true);
    assert.equal(tab.when({ type: "claude-code" }), false);
    // Buzz's Attention plugin turned off: no tab.
    provider = undefined;
    assert.equal(tab.when({ type: "omarchy" }), false);
  } finally {
    for (const fn of cleanups) fn?.();
  }
});

test("the plugins name no private host, person or path", () => {
  for (const dir of ["self-hosted-agents", "orchestrator", "viewport"]) {
    for (const file of fs.readdirSync(path.join(here, "..", dir))) {
      if (/\.(png|test\.mjs)$/.test(file)) continue;
      const text = fs.readFileSync(path.join(here, "..", dir, file), "utf8");
      assert.doesNotMatch(
        text,
        /\.ts\.net|\/home\/[a-z]|github\.com\/(?!block\/|novnc\/)|\b[0-9a-f]{64}\b/i,
        `${dir}/${file}`,
      );
    }
  }
});

test("manifests: stable IDs, display names, categories and tags for every split plugin", () => {
  const read = (p) =>
    JSON.parse(fs.readFileSync(path.join(here, "..", p), "utf8"));
  const expected = [
    [
      "self-hosted-agents/manifest.json",
      "local.buzz-host",
      "Self-hosted Agents",
      "agents",
      ["self-hosted", "remote"],
    ],
    [
      "orchestrator/manifest.json",
      "local.buzz-host.orchestrator",
      "Orchestrator",
      "agents",
      ["orchestration", "workers", "self-hosted"],
    ],
    [
      "viewport/manifest.json",
      "local.buzz-host.viewport",
      "Viewport",
      "agents",
      ["desktop", "vnc", "self-hosted"],
    ],
  ];
  for (const [file, id, name, category, tags] of expected) {
    const m = read(file);
    assert.equal(m.id, id, file);
    assert.equal(m.name, name, file);
    assert.equal(m.apiVersion, 1, file);
    assert.equal(m.updates?.defaultEnabled, true, file);
    assert.equal(m.discovery?.category, category, file);
    assert.deepEqual(m.discovery?.tags, tags, file);
    const dir = path.dirname(path.join(here, "..", file));
    assert.ok(
      fs.statSync(path.join(dir, "icon.png")).size > 1000,
      `${file} has an icon`,
    );
    const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8");
    assert.ok(readme.startsWith(`# ${name}\n`), `${file} README heading`);
    assert.doesNotMatch(
      readme,
      /Remote Agents/,
      `${file} README uses the new name`,
    );
  }
});

test("multi-machine client routes RPCs by machineId and agent pubkey, and fans out allMachines list", async () => {
  const { createClient } = await import("./client.js");

  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  const prevWs = globalThis.WebSocket;
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  const callsByUrl = new Map();
  class MockWebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor(url) {
      this.url = url;
      if (!callsByUrl.has(url)) callsByUrl.set(url, []);
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      callsByUrl.get(this.url).push(msg);
      if (msg.method === "auth") {
        this.onmessage?.({
          data: JSON.stringify({ id: msg.id, result: { role: "admin" } }),
        });
      } else if (msg.method === "list") {
        const agents = this.url.includes("linux")
          ? [{ pubkey: "11".repeat(32), name: "LinuxBot", desktop: true }]
          : [{ pubkey: "22".repeat(32), name: "MacBot", desktop: false }];
        this.onmessage?.({
          data: JSON.stringify({ id: msg.id, result: { agents } }),
        });
      } else if (msg.method === "settings.get") {
        this.onmessage?.({
          data: JSON.stringify({ id: msg.id, result: { hostUrl: this.url } }),
        });
      } else if (msg.method === "provision") {
        this.onmessage?.({
          data: JSON.stringify({
            id: msg.id,
            result: { pubkey: "33".repeat(32) },
          }),
        });
      } else if (msg.method === "activate") {
        this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: {} }) });
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  globalThis.WebSocket = MockWebSocket;

  try {
    localStorage.setItem(
      MACHINES_KEY,
      JSON.stringify([
        {
          id: "linux-1",
          name: "Omarchy",
          url: "wss://linux.example.org:8447",
          token: "bha_linux",
          platform: "linux",
          capabilities: { desktop: true },
          routes: [{ type: "wss", url: "wss://linux.example.org:8447" }],
        },
        {
          id: "mac-1",
          name: "Mac Mini",
          url: "wss://mac.example.org/_buzz-host",
          token: "bha_mac",
          platform: "darwin",
          capabilities: { desktop: false },
          routes: [{ type: "wss", url: "wss://mac.example.org/_buzz-host" }],
        },
      ]),
    );

    const client = createClient();
    try {
      // Fan-out list populates agent-host mapping and tags desktopSupported per machine.
      const combined = await client.call("list", {}, { allMachines: true });
      assert.equal(combined.agents.length, 2);
      const linuxAgent = combined.agents.find((a) => a.name === "LinuxBot");
      const macAgent = combined.agents.find((a) => a.name === "MacBot");
      assert.equal(linuxAgent.desktopSupported, true);
      assert.equal(macAgent.desktopSupported, false);
      assert.equal(
        client.urlForAgent(macAgent.pubkey),
        "wss://mac.example.org/_buzz-host",
      );
      assert.equal(
        client.urlForAgent(linuxAgent.pubkey),
        "wss://linux.example.org:8447",
      );

      // Per-agent RPC automatically routes to the owning machine's WebSocket.
      const hostUrl = "wss://mac.example.org/_buzz-host";
      const macSettings = await client.call("settings.get", {
        pubkey: macAgent.pubkey,
      });
      assert.equal(macSettings.hostUrl, "wss://mac.example.org/_buzz-host");
      const linuxSettings = await client.call("settings.get", {
        pubkey: linuxAgent.pubkey,
      });
      assert.equal(linuxSettings.hostUrl, "wss://linux.example.org:8447");

      // Explicit machineId on provision records the new agent's owning machine.
      const provisioned = await client.call(
        "provision",
        { name: "NewMac" },
        { machineId: "mac-1" },
      );
      assert.equal(provisioned.pubkey, "33".repeat(32));
      const hostMap = JSON.parse(localStorage.getItem(AGENT_HOSTS_KEY));
      assert.equal(hostMap["33".repeat(32)], "mac-1");
      // So does finishing a setup later, by which time Buzz may not know it.
      localStorage.removeItem(AGENT_HOSTS_KEY);
      await client.call(
        "activate",
        { pubkey: "33".repeat(32) },
        { machineId: "mac-1" },
      );
      assert.equal(client.urlForAgent("33".repeat(32)), hostUrl);

      // An agent whose machine isn't known is never looked for on another one.
      const count = () => [...callsByUrl.values()].flat().length;
      const before = count();
      await assert.rejects(
        client.call("remove", { pubkey: "44".repeat(32) }),
        /isn’t connected here/,
      );
      assert.equal(count(), before);
      assert.equal(client.machineFor("44".repeat(32)), undefined);
    } finally {
      client.close();
    }
  } finally {
    globalThis.localStorage = prevStorage;
    globalThis.WebSocket = prevWs;
  }
});

test("a machine that doesn't answer holds back neither the others' agents nor the next list", async (t) => {
  const { createClient } = await import("./client.js");
  const mem = new Map();
  const previous = [globalThis.localStorage, globalThis.WebSocket];
  globalThis.localStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  let asleep = true;
  const opening = [];
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor(url) {
      this.url = url;
      const open = () => this.onopen?.();
      if (asleep && url.includes("asleep")) opening.push(open);
      else queueMicrotask(open);
    }
    send(raw) {
      const { id, method } = JSON.parse(raw);
      const name = this.url.includes("asleep") ? "22" : "11";
      const result =
        method === "list"
          ? { agents: [{ pubkey: name.repeat(32), name }] }
          : { role: "admin" };
      this.onmessage?.({ data: JSON.stringify({ id, result }) });
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  };
  vi.useFakeTimers();
  t.onTestFinished(() => {
    vi.useRealTimers();
    [globalThis.localStorage, globalThis.WebSocket] = previous;
  });
  const machine = (id) => ({
    id,
    name: id,
    url: `wss://${id}.example.org`,
    token: `bha_${id}`,
    platform: "linux",
    routes: [{ type: "wss", url: `wss://${id}.example.org` }],
  });
  localStorage.setItem(
    MACHINES_KEY,
    JSON.stringify([machine("awake"), machine("asleep")]),
  );
  const client = createClient();
  t.onTestFinished(() => client.close());
  const names = (list) => list.agents.map((a) => a.name);
  const parts = [];
  let late = 0;
  let took = 0;
  const list = async () => {
    const started = Date.now();
    const result = await client.call(
      "list",
      {},
      {
        allMachines: true,
        onPart: (part) => parts.push([names(part), part.pending]),
        onLate: () => late++,
      },
    );
    took = Date.now() - started;
    return result;
  };
  const first = list();
  await vi.advanceTimersByTimeAsync(100);
  assert.deepEqual(parts, [[["11"], ["asleep"]]]);
  await vi.advanceTimersByTimeAsync(60_000);
  assert.deepEqual(names(await first), ["11"]);

  const second = list();
  await vi.advanceTimersByTimeAsync(3000);
  const result = await second;
  assert.deepEqual(names(result), ["11"]);
  assert.equal(result.errors[0].machineId, "asleep");
  assert.ok(took <= 2000, `took ${took} ms`);

  // It wakes up: whoever reads is told, and the next list has its agents.
  asleep = false;
  for (const open of opening) open();
  await vi.advanceTimersByTimeAsync(100);
  assert.equal(late, 1);
  const third = list();
  await vi.advanceTimersByTimeAsync(100);
  assert.deepEqual(names(await third), ["11", "22"]);
});

test("Iroh -> WSS multi-route resolution and fallback for RPC and Viewport VNC", async () => {
  const { createClient } = await import("./client.js");

  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  const prevWs = globalThis.WebSocket;
  const prevWindow = globalThis.window;

  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  try {
    const dualMachine = {
      id: "m-dual",
      name: "Dual Machine",
      url: "wss://dual.example.org/_buzz-host",
      token: "bha_secret",
      routes: [
        { type: "iroh", nodeId: "node-1", endpointAddr: "ZW5kcG9pbnQx" },
        { type: "wss", url: "wss://dual.example.org/_buzz-host" },
      ],
    };
    resetIrohTunnelCache();
    globalThis.isTauri = true;
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      __TAURI_INTERNALS__: {
        async invoke(cmd, args) {
          return cmd === "iroh_tunnel_endpoint"
            ? `ws://127.0.0.1:45678/t/tok/${args.machineId}${args.path ?? ""}`
            : cmd === "iroh_tunnel_available";
        },
      },
    };

    // Client tries Iroh first; falls back to WSS on connect failure AND on auth failure
    localStorage.setItem(MACHINES_KEY, JSON.stringify([dualMachine]));
    localStorage.setItem(
      AGENT_HOSTS_KEY,
      JSON.stringify({ ["aa".repeat(32)]: "m-dual" }),
    );

    let mode = "iroh-ok";
    const dialed = [];
    class FallbackMockWs {
      static OPEN = 1;
      readyState = 1;
      constructor(url) {
        this.url = url;
        dialed.push(url);
        queueMicrotask(() => {
          if (
            mode === "iroh-connect-fail" &&
            url.startsWith("ws://127.0.0.1")
          ) {
            this.readyState = 3;
            this.onclose?.();
            return;
          }
          this.onopen?.();
        });
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.method === "auth") {
          if (
            mode === "iroh-auth-fail" &&
            this.url.startsWith("ws://127.0.0.1")
          ) {
            this.onmessage?.({
              data: JSON.stringify({ id: msg.id, error: "token rejected" }),
            });
          } else {
            this.onmessage?.({
              data: JSON.stringify({ id: msg.id, result: { role: "admin" } }),
            });
          }
          return;
        }
        if (msg.method === "hello") {
          this.onmessage?.({
            data: JSON.stringify({
              id: msg.id,
              result: { role: "admin", via: this.url },
            }),
          });
        }
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    globalThis.WebSocket = FallbackMockWs;

    // Iroh succeeds directly
    {
      dialed.length = 0;
      mode = "iroh-ok";
      const client = createClient();
      try {
        const res = await client.call("hello");
        assert.equal(res.via, "ws://127.0.0.1:45678/t/tok/m-dual");
        assert.equal(client.snapshot().routeType, "iroh");
        assert.deepEqual(dialed, ["ws://127.0.0.1:45678/t/tok/m-dual"]);
        // Viewport VNC candidate resolution via client.resolveUrlsForAgent
        const vncUrls = await client.resolveUrlsForAgent(
          "aa".repeat(32),
          "/desktop?ticket=t1",
        );
        assert.deepEqual(vncUrls, [
          {
            routeType: "iroh",
            url: "ws://127.0.0.1:45678/t/tok/m-dual/desktop?ticket=t1",
          },
          {
            routeType: "wss",
            url: "wss://dual.example.org/_buzz-host/desktop?ticket=t1",
          },
        ]);
      } finally {
        client.close();
      }
    }

    // Iroh connect failure falls back to WSS
    {
      dialed.length = 0;
      mode = "iroh-connect-fail";
      const client = createClient();
      try {
        const res = await client.call("hello");
        assert.equal(res.via, "wss://dual.example.org/_buzz-host");
        assert.equal(client.snapshot().routeType, "wss");
        assert.deepEqual(dialed, [
          "ws://127.0.0.1:45678/t/tok/m-dual",
          "wss://dual.example.org/_buzz-host",
        ]);
      } finally {
        client.close();
      }
    }

    // Iroh auth failure falls back to WSS
    {
      dialed.length = 0;
      mode = "iroh-auth-fail";
      const client = createClient();
      try {
        const res = await client.call("hello");
        assert.equal(res.via, "wss://dual.example.org/_buzz-host");
        assert.equal(client.snapshot().routeType, "wss");
        assert.deepEqual(dialed, [
          "ws://127.0.0.1:45678/t/tok/m-dual",
          "wss://dual.example.org/_buzz-host",
        ]);
      } finally {
        client.close();
      }
    }
  } finally {
    globalThis.localStorage = prevStorage;
    globalThis.WebSocket = prevWs;
    delete globalThis.isTauri;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    resetIrohTunnelCache();
  }
});
