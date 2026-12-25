// Self-hosted Agents: quota-recovery settings (draft, guest limits, dirty
// check), the live status summary, and the rendered rows / status card.
import { test } from "vitest";
import assert from "node:assert/strict";
import {
  REMOTE_AGENT_HOSTS_KEY as AGENT_HOSTS_KEY,
  REMOTE_MACHINES_KEY as MACHINES_KEY,
} from "../../features/agents/remote-machines";
import { renderer } from "./test-helpers.mjs";

import { createAbilities } from "./abilities.js";
import { createPanelRows } from "./panel-rows.js";
import { EMPTY, applyGuestConstraints, asConfig } from "./config.js";
import {
  QuotaRecoveryRows,
  RecoveryStatusCard,
  backupOptions,
  formatResetRelative,
  normalizeRecoveryDraft,
  recoveryActions,
  recoveryChanged,
  summarizeRecoveryStatus,
  useRecoveryStatus,
} from "./recovery.js";
import { createType } from "./type.js";
import { ui as uiKitOf } from "./ui.js";

const NOW = Date.parse("2026-11-30T12:00:00Z");

test("config: auto-resume defaults on (only an explicit false is off); asConfig normalizes; a backup equal to the primary is dropped", () => {
  assert.deepEqual(EMPTY.quotaRecovery, {
    autoResume: true,
    backupRuntime: "",
    backupModel: "",
    backupProfile: "",
  });
  assert.deepEqual(
    asConfig({
      runtime: "claude",
      quotaRecovery: {
        autoResume: true,
        backupRuntime: "claude",
        backupModel: "x",
      },
    }).quotaRecovery,
    { autoResume: true, backupRuntime: "", backupModel: "", backupProfile: "" },
  );
  assert.deepEqual(
    normalizeRecoveryDraft(
      { backupRuntime: "antigravity", backupProfile: "work", backupModel: "g" },
      "claude",
    ),
    {
      autoResume: true,
      backupRuntime: "antigravity",
      backupModel: "g",
      backupProfile: "",
    },
  );
  assert.deepEqual(
    normalizeRecoveryDraft(
      { backupRuntime: "hermes", backupProfile: "work" },
      "claude",
    ).backupProfile,
    "work",
  );
  assert.equal(
    normalizeRecoveryDraft(undefined).autoResume,
    true,
    "unset → on",
  );
  assert.equal(
    normalizeRecoveryDraft({ autoResume: false }).autoResume,
    false,
    "explicit false → off",
  );
  assert.equal(
    asConfig({ runtime: "claude", quotaRecovery: { autoResume: false } })
      .quotaRecovery.autoResume,
    false,
  );
  assert.equal(asConfig({ runtime: "claude" }).quotaRecovery.autoResume, true);
  assert.equal(
    recoveryChanged({ autoResume: true }, { autoResume: false }),
    true,
  );
  assert.equal(
    recoveryChanged({}, { autoResume: true }),
    false,
    "unset and on are the same setting",
  );
  assert.equal(
    recoveryChanged(
      { backupRuntime: "hermes", backupModel: " m " },
      { backupRuntime: "hermes", backupModel: "m" },
    ),
    false,
  );
  assert.equal(recoveryChanged(undefined, EMPTY.quotaRecovery), false);
});

test("guest constraints: the backup must be one of the token's runtimes; no host profile", () => {
  const guest = {
    role: "guest",
    limits: { allowedRuntimes: ["claude", "hermes"], maxConcurrency: 2 },
  };
  const draft = {
    ...EMPTY,
    runtime: "claude",
    quotaRecovery: {
      autoResume: true,
      backupRuntime: "antigravity",
      backupModel: "g",
      backupProfile: "",
    },
  };
  assert.deepEqual(applyGuestConstraints(draft, guest).quotaRecovery, {
    autoResume: true,
    backupRuntime: "",
    backupModel: "",
    backupProfile: "",
  });
  const hermes = applyGuestConstraints(
    {
      ...draft,
      quotaRecovery: { backupRuntime: "hermes", backupProfile: "work" },
    },
    guest,
  );
  assert.deepEqual(hermes.quotaRecovery, {
    autoResume: true,
    backupRuntime: "hermes",
    backupModel: "",
    backupProfile: "",
  });
  assert.deepEqual(
    backupOptions({ primary: "claude", serverInfo: guest }).map((o) => o.value),
    ["", "hermes"],
  );
  assert.deepEqual(
    backupOptions({ primary: "claude" }).map((o) => o.value),
    ["", "hermes", "antigravity"],
  );
  assert.deepEqual(
    backupOptions({ primary: "codex" }).map((o) => o.value),
    ["", "claude", "hermes", "antigravity"],
    "a Codex primary still gets backups",
  );
});

test("summarizeRecoveryStatus: off, ready, limit reached, on the backup, waiting to continue", () => {
  assert.equal(
    summarizeRecoveryStatus(
      {
        settings: { autoResume: false },
        holds: [],
        pendingResumes: [],
        failovers: [],
      },
      NOW,
    ).label,
    "Off",
  );
  assert.equal(
    summarizeRecoveryStatus(
      { settings: {}, holds: [], pendingResumes: [], failovers: [] },
      NOW,
    ).label,
    "Ready",
    "unset auto-resume is on",
  );
  assert.equal(
    summarizeRecoveryStatus(
      {
        settings: { autoResume: true },
        holds: [],
        pendingResumes: [],
        failovers: [],
      },
      NOW,
    ).label,
    "Ready",
  );
  const reset = NOW + 2 * 3_600_000 + 15 * 60_000;
  const hold = {
    holdKey: "claude:engine",
    runtime: "claude",
    resetsAtMs: reset,
    nextProbeAtMs: reset + 30_000,
    active: true,
  };
  const held = summarizeRecoveryStatus(
    {
      settings: { autoResume: true },
      holds: [hold],
      pendingResumes: [],
      failovers: [],
    },
    NOW,
  );
  assert.equal(held.tone, "warning");
  assert.equal(held.label, "Limit reached");
  assert.match(
    held.lines[0],
    /^Claude Code at its usage limit · resets .* \(in 2h 15m\)$/,
  );
  const failed = summarizeRecoveryStatus(
    {
      settings: { backupRuntime: "antigravity" },
      holds: [hold],
      pendingResumes: [],
      failovers: [
        {
          channelId: "c",
          primary: { runtime: "claude" },
          backup: { runtime: "antigravity" },
        },
      ],
    },
    NOW,
  );
  assert.equal(failed.label, "Using Antigravity");
  const queued = summarizeRecoveryStatus(
    {
      settings: { autoResume: true },
      holds: [{ ...hold, nextProbeAtMs: NOW - 1 }],
      pendingResumes: [
        { resumeAtMs: NOW + 45_000 },
        { resumeAtMs: NOW + 90_000 },
      ],
      failovers: [],
    },
    NOW,
  );
  assert.equal(queued.tone, "info");
  assert.equal(queued.label, "2 waiting to continue");
  assert.match(queued.lines.at(-1), /^2 conversations will continue in 45s/);
  const family = summarizeRecoveryStatus(
    {
      holds: [
        {
          ...hold,
          holdKey: "antigravity:family:gemini",
          runtime: "antigravity",
          resetsAtMs: null,
        },
      ],
    },
    NOW,
  );
  assert.equal(
    family.lines[0],
    "Antigravity (gemini) at its usage limit · no reset time given",
  );
  assert.equal(formatResetRelative(NOW - 1, NOW), "now");
  assert.equal(formatResetRelative(NOW + 26 * 3_600_000, NOW), "in 1d 2h");
});

/** Minimal agentUi stand-ins (Buzz's real ones render the same props). */
function fakeAgentUi(React) {
  const h = React.createElement;
  return {
    SettingsGroup: ({ children }) => h("section", null, children),
    PreferenceRow: ({ title, subtitle, trailing }) =>
      h(
        "div",
        { "data-row": title },
        h("b", null, title),
        subtitle && h("i", null, subtitle),
        trailing,
      ),
    Select: ({ label, value, groups, onValueChange, disabled }) =>
      h(
        "label",
        null,
        label,
        h(
          "select",
          {
            "aria-label": label,
            value,
            disabled,
            onChange: (e) => onValueChange(e.target.value),
          },
          groups
            .flatMap((g) => g.options)
            .map((o) => h("option", { key: o.value, value: o.value }, o.label)),
        ),
      ),
    ModelPicker: ({ label, value }) =>
      h("div", { "data-picker": label }, `${label}: ${value || "default"}`),
    Button: ({ children, size: _size, ...props }) =>
      h("button", { type: "button", ...props }, children),
  };
}

function stubClient(answers = {}) {
  const calls = [];
  return {
    calls,
    async call(method, params = {}) {
      calls.push({ method, params });
      const answer = answers[method];
      return typeof answer === "function" ? answer(params) : answer;
    },
  };
}

test("rendered: Quota recovery rows toggle auto-resume, pick a backup (not the primary), and show its model", async () => {
  const r = await renderer();
  const ui = fakeAgentUi(r.React);
  const client = stubClient({
    models: { models: [{ id: "gemini-3-pro", name: "Gemini 3 Pro" }] },
  });
  let draft = { ...EMPTY, runtime: "claude" };
  const changes = [];
  function Host() {
    const [value, setValue] = r.React.useState(draft);
    draft = value;
    return r.React.createElement(QuotaRecoveryRows, {
      React: r.React,
      ui,
      client,
      draft: value,
      onChange: (quotaRecovery) => {
        changes.push(quotaRecovery);
        setValue({ ...value, quotaRecovery });
      },
    });
  }
  await r.render(r.React.createElement(Host));
  const sw = r.container.querySelector('[role="switch"]');
  assert.equal(sw.getAttribute("aria-checked"), "true", "on by default");
  assert.doesNotMatch(r.text(), /Backup model/);
  assert.equal(
    client.calls.length,
    0,
    "no model list until a backup is chosen",
  );
  await r.click("Continue when the limit resets");
  assert.equal(
    r.container.querySelector('[role="switch"]').getAttribute("aria-checked"),
    "false",
  );
  assert.deepEqual(
    changes.at(-1),
    {
      autoResume: false,
      backupRuntime: "",
      backupModel: "",
      backupProfile: "",
    },
    "the opt-out is an explicit false",
  );
  await r.click("Continue when the limit resets");
  assert.equal(
    r.container.querySelector('[role="switch"]').getAttribute("aria-checked"),
    "true",
  );
  const options = [
    ...r.container.querySelectorAll(
      'select[aria-label="If the usage limit is reached, use"] option',
    ),
  ].map((o) => o.value);
  assert.deepEqual(options, ["", "hermes", "antigravity"]);
  await r.select("If the usage limit is reached, use", "antigravity");
  assert.match(r.text(), /Backup model: default/);
  assert.deepEqual(
    client.calls.map((c) => [c.method, c.params.runtime]),
    [["models", "antigravity"]],
  );
  assert.deepEqual(changes.at(-1), {
    autoResume: true,
    backupRuntime: "antigravity",
    backupModel: "",
    backupProfile: "",
  });
});

test("rendered: status card shows the hold and runs Try now / Don't continue", async () => {
  const r = await renderer();
  const ui = fakeAgentUi(r.React);
  const reset = Date.now() + 3_600_000;
  const status = {
    live: true,
    settings: { autoResume: true },
    holds: [
      {
        holdKey: "claude:engine",
        runtime: "claude",
        resetsAtMs: reset,
        nextProbeAtMs: reset + 30_000,
        active: true,
      },
    ],
    pendingResumes: [{ scopeKey: "c", resumeAtMs: reset + 30_000 }],
    failovers: [],
  };
  const client = stubClient({
    "recovery.releaseHold": { releasedKeys: ["claude:engine"] },
    "recovery.cancel": { cancelledCount: 1 },
  });
  let refreshed = 0;
  const recovery = { refresh: () => refreshed++ };
  const actions = recoveryActions({
    client,
    pubkey: "p",
    recovery,
    setBusy() {},
    setError() {},
  });
  await r.render(
    r.React.createElement(RecoveryStatusCard, {
      React: r.React,
      ui,
      status,
      ...actions,
    }),
  );
  assert.match(r.text(), /Limit reached/);
  assert.match(r.text(), /Claude Code at its usage limit/);
  await r.click("Try now");
  await r.click("Don't continue");
  assert.deepEqual(
    client.calls.map((c) => [c.method, c.params]),
    [
      ["recovery.releaseHold", { pubkey: "p", all: true }],
      ["recovery.cancel", { pubkey: "p", all: true }],
    ],
  );
  assert.equal(refreshed, 2);
  // Compact (Identity banner): nothing while idle.
  await r.render(
    r.React.createElement(RecoveryStatusCard, {
      React: r.React,
      ui,
      status: { settings: {}, holds: [], pendingResumes: [], failovers: [] },
      compact: true,
    }),
  );
  assert.equal(r.text(), "");
});

test("rendered: a status read again redraws only when it changed", async () => {
  const r = await renderer();
  let status = {
    live: true,
    settings: {},
    holds: [],
    pendingResumes: [],
    failovers: [],
  };
  const client = stubClient({
    "recovery.status": () => structuredClone(status),
  });
  let draws = 0;
  let recovery;
  function Host() {
    draws++;
    recovery = useRecoveryStatus(r.React, client, "p");
    return null;
  }
  await r.render(r.React.createElement(Host));
  const refresh = () =>
    r.React.act(async () => {
      recovery.refresh();
      await new Promise((done) => setTimeout(done, 5));
    });
  await refresh(); // React may draw once more before it skips
  const before = draws;
  await refresh();
  await refresh();
  assert.equal(client.calls.length, 4);
  assert.equal(draws, before, "nothing new");
  status = {
    ...status,
    pendingResumes: [{ scopeKey: "c", resumeAtMs: Date.now() + 60_000 }],
  };
  await refresh();
  assert.ok(draws > before);
  assert.equal(recovery.status.pendingResumes.length, 1);
});

test("rendered: Identity (agentUi) keeps Harness/Model/Instructions + hold banner; Settings owns access, sessions and quota recovery, each saving only its own fields", async () => {
  const r = await renderer();
  const h = r.React.createElement;
  const agentUi = {
    version: 1,
    ...fakeAgentUi(r.React),
    AgentInstructions: ({ value }) =>
      h("textarea", { "aria-label": "Instructions", value, readOnly: true }),
    AgentSaveButton: ({ form, dirty }) =>
      h(
        "button",
        { type: "submit", form, "aria-label": "Save", disabled: !dirty },
        "Save",
      ),
  };
  const reset = Date.now() + 3_600_000;
  let saved;
  let switched;
  const answers = {
    hello: { role: "admin" },
    "settings.get": {
      runtime: "claude",
      model: "",
      profile: "",
      concurrency: 4,
      runner: "host",
      respondTo: "owner-only",
      respondToAllowlist: [],
      quotaRecovery: {
        autoResume: false,
        backupRuntime: "",
        backupModel: "",
        backupProfile: "",
      },
      status: "active",
    },
    "instructions.get": { instructions: "be nice" },
    "recovery.status": {
      live: true,
      settings: { autoResume: false },
      holds: [
        {
          holdKey: "claude:engine",
          runtime: "claude",
          resetsAtMs: reset,
          nextProbeAtMs: reset + 30_000,
          active: true,
        },
      ],
      pendingResumes: [],
      failovers: [],
    },
    models: { models: [] },
    "hermes.profiles": {
      profiles: [
        { name: "default", model: "" },
        { name: "work", model: "" },
      ],
    },
    "settings.set": (params) => {
      saved = params;
      return { status: "active" };
    },
    restart: { status: "active" },
    "attention.view": { enabled: true },
    "attention.set": () =>
      new Promise((resolve) => {
        switched = resolve;
      }),
  };
  const snap = {
    status: "ready",
    url: "wss://host.example",
    session: { role: "admin" },
    epoch: 0,
  };
  const client = {
    calls: [],
    panelRows: createPanelRows(),
    async call(method, params = {}) {
      this.calls.push({ method, params });
      const a = answers[method];
      return typeof a === "function" ? a(params) : a;
    },
    snapshot: () => snap,
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  const ctx = {
    reflect: { get: (key) => (key === "agentUi" ? agentUi : undefined) },
    agents: { register() {} },
  };
  const { SettingsTab } = createType({
    React: r.React,
    client,
    ctx,
    uiKit: uiKitOf(r.React),
    invalidateCatalog() {},
    ActivityTab: () => null,
    ...createAbilities({ React: r.React, client }),
    hostedModels: {},
    hostedSessions: {},
  });
  const submit = async () => {
    const form = r.container.querySelector("form");
    await r.React.act(async () =>
      form.dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  // Identity: who the agent is, plus the hold banner while a hold is active.
  await r.render(
    h(SettingsTab, { agent: { pubkey: "d".repeat(64), name: "Po" } }),
  );
  assert.match(
    r.text(),
    /Limit reached/,
    "the Identity banner while a hold is active",
  );
  assert.match(r.text(), /Harness/);
  assert.match(r.text(), /Model: default/);
  for (const moved of [
    /Continue when the limit resets/,
    /If the usage limit is reached, use/,
    /Parallel conversations/,
    /Who can talk to this agent/,
    /Sandbox runner/,
  ])
    assert.doesNotMatch(r.text(), moved, `${moved} moved to the Settings tab`);
  await r.select("Harness", "hermes");
  await submit();
  assert.deepEqual(
    saved,
    {
      pubkey: "d".repeat(64),
      runtime: "hermes",
      model: "",
      effort: "",
      profile: "",
      customRuntimes: true,
    },
    "Identity saves only harness/model/effort/profile (and says it lists custom runtimes)",
  );

  // Settings: access, sessions, the full recovery card and its rows.
  saved = undefined;
  await r.render(
    h(SettingsTab, {
      key: "runtime",
      agent: { pubkey: "d".repeat(64), name: "Po" },
      settingsSection: "runtime",
    }),
  );
  assert.match(r.text(), /Usage limit/);
  assert.match(r.text(), /Try again now/);
  assert.match(r.text(), /Parallel conversations/);
  assert.match(r.text(), /Who can talk to this agent/);
  assert.doesNotMatch(r.text(), /Sandbox runner/, "Advanced starts collapsed");
  assert.match(
    r.text(),
    /Runs directly on the machine/,
    "and names what it holds",
  );
  assert.equal(
    r.container
      .querySelector('[aria-label="Advanced"]')
      .getAttribute("aria-description"),
    "Runs directly on the machine",
    "aloud too",
  );
  await r.click("Advanced");
  assert.match(r.text(), /Sandbox runner/);
  assert.doesNotMatch(
    r.text(),
    /schedulers/i,
    "no runtime scheduler switch (owner decision 2026-12-12)",
  );
  assert.doesNotMatch(
    r.text(),
    /Isolation & access/,
    "no read-only duplicate of the editable rows",
  );
  assert.equal(
    r.container.querySelector('select[aria-label="Harness"]'),
    null,
    "Harness stays on Identity",
  );
  await r.click("Continue when the limit resets");
  await r.select("If the usage limit is reached, use", "hermes");
  await r.select("Parallel conversations", "2");
  // Restarting before saving keeps the edits.
  await r.click("Restart");
  assert.match(r.text(), /Restarted\./);
  // Nor does a save run into a switch being changed, which would undo it.
  await r.click("Watch and check in");
  await submit();
  assert.equal(saved, undefined);
  await r.React.act(async () => switched({}));
  await submit();
  assert.deepEqual(saved?.quotaRecovery, {
    autoResume: true,
    backupRuntime: "hermes",
    backupModel: "",
    backupProfile: "",
  });
  assert.equal(saved.concurrency, 2);
  assert.equal(
    "respondTo" in saved || "respondToAllowlist" in saved,
    false,
    "unchanged access is not sent",
  );
  for (const key of [
    "runtime",
    "model",
    "effort",
    "profile",
    "allowRuntimeSchedulers",
  ])
    assert.equal(key in saved, false, `Settings never sends ${key}`);
});

/** A settings tab over a pretend machine that keeps what is saved on it. */
async function settingsTab(props = {}) {
  const r = await renderer();
  const h = r.React.createElement;
  const pubkey = "d".repeat(64);
  const host = {
    settings: {
      runtime: "claude",
      concurrency: 4,
      runner: "host",
      quotaRecovery: { autoResume: true },
      status: "active",
    },
    instructions: "old",
    fail: "",
  };
  const watchers = [];
  const client = {
    panelRows: createPanelRows(),
    async call(method, params = {}) {
      if (host.fail === method)
        throw new Error("Connection to buzz-host closed");
      if (method === "settings.get") return structuredClone(host.settings);
      if (method === "instructions.get")
        return { instructions: host.instructions };
      if (method === "settings.set") {
        const { quotaRecovery, ...rest } = params;
        Object.assign(host.settings, rest);
        Object.assign(host.settings.quotaRecovery, quotaRecovery);
        return { status: "active" };
      }
      if (method === "instructions.set") {
        if (params.base !== host.instructions)
          throw new Error("CHANGED: Its instructions were changed elsewhere.");
        host.instructions = params.instructions;
      }
      return {};
    },
    watch: ({ topics, refresh }) => {
      if (topics.includes("agents")) watchers.push(refresh);
      return () => {};
    },
    pushes: () => true,
    snapshot: () => snap,
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  const snap = { status: "ready", session: { role: "admin" }, epoch: 0 };
  const agentUi = {
    version: 1,
    ...fakeAgentUi(r.React),
    AgentInstructions: ({ value, onChange }) =>
      h(
        "button",
        { type: "button", onClick: () => onChange("mine") },
        `Instructions: ${value}`,
      ),
    AgentSaveButton: () => null,
  };
  const { SettingsTab } = createType({
    React: r.React,
    client,
    ctx: {
      reflect: { get: (key) => (key === "agentUi" ? agentUi : undefined) },
      agents: { register() {} },
    },
    uiKit: uiKitOf(r.React),
    invalidateCatalog() {},
    ActivityTab: () => null,
    hostedModels: {},
    hostedSessions: {},
  });
  await r.render(h(SettingsTab, { agent: { pubkey, name: "Po" }, ...props }));
  return {
    r,
    host,
    async changed() {
      await r.act(async () => {
        for (const refresh of watchers) refresh();
      });
      await r.flush();
    },
    async save() {
      await r.act(async () =>
        r.container
          .querySelector("form")
          .dispatchEvent(
            new window.Event("submit", { bubbles: true, cancelable: true }),
          ),
      );
      await r.flush();
    },
  };
}

test("Settings saves only what was changed here, over what was changed elsewhere", async () => {
  const tab = await settingsTab({ settingsSection: "runtime" });
  tab.host.settings.runner = "docker";
  tab.host.settings.quotaRecovery.autoResume = false;
  await tab.r.select("Parallel conversations", "2");
  await tab.save();
  assert.equal(tab.host.settings.concurrency, 2);
  assert.equal(tab.host.settings.runner, "docker");
  assert.equal(tab.host.settings.quotaRecovery.autoResume, false);
});

test("Settings shows a change made elsewhere and keeps the edits made here", async () => {
  const tab = await settingsTab({ settingsSection: "runtime" });
  const picked = (label) =>
    tab.r.container.querySelector(`select[aria-label="${label}"]`).value;
  await tab.r.select("Parallel conversations", "2");
  tab.host.settings.quotaRecovery.backupRuntime = "hermes";
  await tab.changed();
  assert.equal(picked("Parallel conversations"), "2");
  assert.equal(picked("If the usage limit is reached, use"), "hermes");
});

test("Settings shows what the machine has after a save", async () => {
  const tab = await settingsTab({ settingsSection: "runtime" });
  const picked = (label) =>
    tab.r.container.querySelector(`select[aria-label="${label}"]`).value;
  // Changed elsewhere, and this tab wasn't told.
  tab.host.settings.quotaRecovery.backupRuntime = "hermes";
  await tab.r.select("Parallel conversations", "2");
  assert.equal(picked("If the usage limit is reached, use"), "");
  await tab.save();
  assert.equal(picked("Parallel conversations"), "2");
  assert.equal(picked("If the usage limit is reached, use"), "hermes");
  assert.match(tab.r.text(), /Saved\./);
});

test("an edit saved by half can be saved again", async () => {
  const tab = await settingsTab();
  await tab.r.click("Instructions: old");
  await tab.r.select("Harness", "hermes");
  tab.host.fail = "settings.set";
  await tab.save();
  assert.equal(tab.host.instructions, "mine");
  assert.match(tab.r.text(), /didn’t answer/);
  tab.host.fail = "";
  await tab.save();
  assert.equal(tab.host.settings.runtime, "hermes");
  assert.match(tab.r.text(), /Saved\./);
});

test("instructions changed elsewhere aren't replaced, and can be loaded without losing other edits", async () => {
  const tab = await settingsTab();
  await tab.r.click("Instructions: old");
  await tab.r.select("Harness", "hermes");
  tab.host.instructions = "theirs";
  await tab.changed();
  await tab.save();
  assert.equal(tab.host.instructions, "theirs");
  assert.match(tab.r.text(), /changed somewhere else/);
  await tab.r.click("Load the new version");
  assert.match(tab.r.text(), /Instructions: theirs/);
  await tab.save();
  assert.equal(tab.host.instructions, "theirs");
  assert.equal(tab.host.settings.runtime, "hermes");
});

test("rendered: Identity offers the harness's effort levels and saves the pick; a harness without levels shows no Effort row", async () => {
  const r = await renderer();
  const h = r.React.createElement;
  const agentUi = {
    version: 1,
    ...fakeAgentUi(r.React),
    AgentInstructions: () => null,
    AgentSaveButton: () => null,
  };
  let saved;
  const efforts = {
    claude: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
    hermes: [],
  };
  const answers = {
    hello: { role: "admin" },
    "settings.get": {
      runtime: "claude",
      model: "",
      effort: "",
      profile: "",
      concurrency: 4,
      runner: "host",
      respondTo: "owner-only",
      respondToAllowlist: [],
      quotaRecovery: {
        autoResume: true,
        backupRuntime: "",
        backupModel: "",
        backupProfile: "",
      },
      status: "active",
    },
    "instructions.get": { instructions: "" },
    "recovery.status": {
      live: true,
      settings: {},
      holds: [],
      pendingResumes: [],
      failovers: [],
    },
    models: (p) => ({ models: [], efforts: efforts[p.runtime] ?? [] }),
    "hermes.profiles": { profiles: [{ name: "default", model: "" }] },
    "settings.set": (params) => {
      saved = params;
      return { status: "active" };
    },
  };
  const snap = {
    status: "ready",
    url: "wss://host.example",
    session: { role: "admin" },
    epoch: 0,
  };
  const client = {
    async call(method, params = {}) {
      const a = answers[method];
      return typeof a === "function" ? a(params) : a;
    },
    snapshot: () => snap,
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  const ctx = {
    reflect: { get: (key) => (key === "agentUi" ? agentUi : undefined) },
    agents: { register() {} },
  };
  const { SettingsTab } = createType({
    React: r.React,
    client,
    ctx,
    uiKit: uiKitOf(r.React),
    invalidateCatalog() {},
    ActivityTab: () => null,
    hostedModels: {},
    hostedSessions: {},
  });
  await r.render(
    h(SettingsTab, { agent: { pubkey: "d".repeat(64), name: "Po" } }),
  );
  const effortSelect = () =>
    r.container.querySelector('select[aria-label="Effort"]');
  assert.ok(effortSelect(), "Claude lists effort levels");
  assert.deepEqual(
    [...effortSelect().options].map((o) => o.value),
    ["", "low", "high"],
  );
  await r.select("Effort", "high");
  const form = r.container.querySelector("form");
  await r.React.act(async () =>
    form.dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(saved, {
    pubkey: "d".repeat(64),
    runtime: "claude",
    model: "",
    effort: "high",
    profile: "",
    customRuntimes: true,
  });

  // A runtime change drops the level; Hermes here lists none, so the row goes away.
  await r.select("Harness", "hermes");
  assert.equal(effortSelect(), null, "no Effort row without levels");

  // Codex is offered to nobody; an agent still on it shows so, and can leave it.
  const harness = () =>
    r.container.querySelector('select[aria-label="Harness"]');
  assert.ok(![...harness().options].some((o) => o.value === "codex"));
  answers["settings.get"] = { ...answers["settings.get"], runtime: "codex" };
  await r.render(
    h(SettingsTab, {
      key: "codex",
      agent: { pubkey: "c".repeat(64), name: "Cody" },
    }),
  );
  assert.equal(harness().value, "codex");
  assert.match(harness().selectedOptions[0].textContent, /no longer supported/);
  await r.select("Harness", "claude");
  assert.ok(![...harness().options].some((o) => o.value === "codex"));
});

test("rendered: an agent's Identity and Settings tabs ask the agent's own machine for models, Hermes profiles and hello, not the active one", async (t) => {
  const pubkey = "e".repeat(64);
  const mem = new Map([
    [
      MACHINES_KEY,
      JSON.stringify([
        { id: "m-m1", name: "m1", url: "wss://m1.example" },
        { id: "m-omarchy", name: "omarchy", url: "wss://omarchy.example" },
      ]),
    ],
    [AGENT_HOSTS_KEY, JSON.stringify({ [pubkey]: "m-omarchy" })],
  ]);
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
  const r = await renderer();
  const h = r.React.createElement;
  const agentUi = {
    version: 1,
    ...fakeAgentUi(r.React),
    AgentInstructions: () => null,
    AgentSaveButton: () => null,
  };
  const answers = {
    hello: { role: "admin" },
    "settings.get": {
      runtime: "hermes",
      model: "",
      profile: "",
      concurrency: 4,
      runner: "host",
      respondTo: "owner-only",
      respondToAllowlist: [],
      quotaRecovery: {
        autoResume: true,
        backupRuntime: "hermes",
        backupModel: "",
        backupProfile: "",
      },
      status: "active",
    },
    "instructions.get": { instructions: "" },
    "recovery.status": {
      live: true,
      settings: {},
      holds: [],
      pendingResumes: [],
      failovers: [],
    },
    models: { models: [] },
    "hermes.profiles": { profiles: [{ name: "default", model: "" }] },
  };
  const snap = {
    status: "ready",
    url: "wss://m1.example",
    machineId: "m-m1",
    session: { role: "admin" },
    epoch: 0,
  };
  const client = {
    calls: [],
    async call(method, params = {}, options = {}) {
      this.calls.push({ method, params, machineId: options.machineId });
      return answers[method];
    },
    snapshot: () => snap,
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  const ctx = {
    reflect: { get: (key) => (key === "agentUi" ? agentUi : undefined) },
    agents: { register() {} },
  };
  const { SettingsTab } = createType({
    React: r.React,
    client,
    ctx,
    uiKit: uiKitOf(r.React),
    invalidateCatalog() {},
    ActivityTab: () => null,
    hostedModels: {},
    hostedSessions: {},
  });
  const agentless = () =>
    client.calls.filter((c) =>
      ["models", "hermes.profiles", "hello"].includes(c.method),
    );

  await r.render(h(SettingsTab, { agent: { pubkey, name: "Giraffe" } }));
  assert.ok(
    agentless().some((c) => c.method === "hermes.profiles"),
    "Identity lists Hermes profiles",
  );
  assert.ok(
    agentless().some((c) => c.method === "models"),
    "Identity lists models",
  );
  assert.deepEqual(
    agentless().filter((c) => c.machineId !== "m-omarchy"),
    [],
    "Identity: every list call goes to the agent's machine",
  );

  client.calls.length = 0;
  answers["settings.get"] = { ...answers["settings.get"], runtime: "claude" };
  await r.render(
    h(SettingsTab, {
      key: "runtime",
      agent: { pubkey, name: "Giraffe" },
      settingsSection: "runtime",
    }),
  );
  assert.ok(
    agentless().some((c) => c.method === "hermes.profiles"),
    "Settings lists the backup's Hermes profiles",
  );
  assert.deepEqual(
    agentless().filter((c) => c.machineId !== "m-omarchy"),
    [],
    "Settings: every list call goes to the agent's machine",
  );
});

test("remote.attention: the app's hosted check-ins read and save the agent's record through Buzz's Attention RPCs", async () => {
  const r = await renderer();
  const attention = {
    "interest/x": {
      slug: "interest/x",
      value: { type: "interest", instructions: "x" },
      modifiedAt: 1,
    },
  };
  const calls = [];
  const answers = {
    "attention.view": {
      enabled: true,
      record: { attention, skipped: {}, timers: {} },
    },
    "attention.change": {},
  };
  const client = {
    async call(method, params = {}, options = {}) {
      calls.push({ method, params, options });
      return answers[method];
    },
    snapshot: () => ({ status: "ready", session: { role: "admin" } }),
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  let registered;
  const ctx = {
    reflect: { get: () => undefined },
    agents: {
      register(type) {
        registered ??= type;
      },
    },
  };
  createType({
    React: r.React,
    client,
    ctx,
    uiKit: uiKitOf(r.React),
    invalidateCatalog() {},
    ActivityTab: () => null,
    hostedModels: {},
    hostedSessions: {},
  });
  const remote = registered.remote;
  const signal = new AbortController().signal;
  const pubkey = "d".repeat(64);
  assert.deepEqual(
    await remote.attention.get({ pubkey, community: "wss://r", signal }),
    { attention, enabled: true },
  );
  assert.equal(calls[0].method, "attention.view");
  assert.equal(calls[0].options.signal, signal);
  const change = { "interest/x": null };
  await remote.attention.set({
    pubkey,
    community: "wss://r",
    attention: change,
    expected: attention,
    signal,
  });
  assert.deepEqual(calls[1].params, {
    pubkey,
    change: { attention: change, attentionExpected: attention },
  });
  assert.equal(calls[1].method, "attention.change");
});

test("remote.interruptChannel stops a top-level turn: interrupt with no thread root", async () => {
  const r = await renderer();
  const calls = [];
  const client = {
    async call(method, params = {}, options = {}) {
      calls.push({ method, params, options });
      return { cancelled: true };
    },
    snapshot: () => ({ status: "ready", session: { role: "admin" } }),
    subscribe: () => () => {},
    sessionFor: () => null,
    machineFor: () => undefined,
  };
  let registered;
  const ctx = {
    reflect: { get: () => undefined },
    agents: {
      register(type) {
        registered ??= type;
      },
    },
  };
  createType({
    React: r.React,
    client,
    ctx,
    uiKit: uiKitOf(r.React),
    invalidateCatalog() {},
    ActivityTab: () => null,
    hostedModels: {},
    hostedSessions: {},
  });
  const signal = new AbortController().signal;
  const pubkey = "d".repeat(64);
  assert.equal(
    await registered.remote.interruptChannel({
      pubkey,
      community: "wss://r",
      channelId: "dm",
      signal,
    }),
    true,
  );
  assert.equal(calls[0].method, "interrupt");
  assert.deepEqual(calls[0].params, {
    pubkey,
    channelId: "dm",
    threadRootId: null,
  });
  assert.equal(calls[0].options.signal, signal);
});
