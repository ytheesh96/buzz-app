// Self-hosted Agents: custom runtimes (`buzz-host runtimes add`) in the
// agent's Harness and backup-runtime dropdowns, read from the machine's
// `hello` list, and the saved runtime move that says this app knows them.
import { test } from "vitest";
import assert from "node:assert/strict";
import { renderer } from "./test-helpers.mjs";
import {
  applyRunnerChange,
  isCustomRuntime,
  runtimeTitle,
  runtimesFrom,
} from "./config.js";
import { backupOptions } from "./recovery.js";
import { ui as uiKitOf } from "./ui.js";

const OWNER_HELLO = {
  role: "admin",
  runtimes: [
    { id: "claude", title: "Claude Code", available: true },
    { id: "hermes", title: "Hermes", available: true },
    { id: "antigravity", title: "Antigravity", available: false },
    { id: "custom:opencode", title: "OpenCode", available: true, custom: true },
  ],
};

test("runtimesFrom: the machine's list (custom ones marked), else the built-ins; titles follow it", () => {
  assert.deepEqual(
    runtimesFrom(OWNER_HELLO).map((r) => [r.id, r.title, r.custom === true]),
    [
      ["claude", "Claude Code", false],
      ["hermes", "Hermes", false],
      ["antigravity", "Antigravity", false],
      ["custom:opencode", "OpenCode", true],
    ],
  );
  // An older host (no list) or an empty one: the fixed built-ins.
  assert.deepEqual(
    runtimesFrom({ role: "admin" }).map((r) => r.id),
    ["claude", "hermes", "antigravity"],
  );
  assert.deepEqual(
    runtimesFrom(undefined).map((r) => r.id),
    ["claude", "hermes", "antigravity"],
  );
  // Codex and a custom-looking id the host didn't mark custom are never offered.
  assert.deepEqual(
    runtimesFrom({
      runtimes: [
        { id: "claude", title: "Claude Code" },
        { id: "codex", title: "Codex" },
        { id: "custom:sneaky", title: "Sneaky" },
      ],
    }).map((r) => r.id),
    ["claude"],
  );
  assert.equal(runtimeTitle("custom:opencode", OWNER_HELLO), "OpenCode");
  assert.equal(runtimeTitle("custom:opencode"), "opencode");
  assert.equal(runtimeTitle("claude"), "Claude Code");
  assert.equal(isCustomRuntime("custom:x"), true);
  assert.equal(isCustomRuntime("claude"), false);
});

test("custom runtimes are never a backup, and a sandboxed agent goes back to Claude Code", () => {
  assert.deepEqual(
    backupOptions({ primary: "custom:opencode", serverInfo: OWNER_HELLO }).map(
      (o) => o.value,
    ),
    ["", "claude", "hermes", "antigravity"],
    "a custom primary fails over to a built-in",
  );
  assert.deepEqual(
    backupOptions({ primary: "claude", serverInfo: OWNER_HELLO }).map(
      (o) => o.value,
    ),
    ["", "hermes", "antigravity"],
  );
  const moved = applyRunnerChange(
    { runtime: "custom:opencode", model: "x", effort: "high", runner: "host" },
    "docker",
  );
  assert.deepEqual(
    { runtime: moved.runtime, model: moved.model, effort: moved.effort },
    { runtime: "claude", model: "", effort: "" },
  );
  assert.equal(
    applyRunnerChange({ runtime: "hermes", runner: "host" }, "docker").runtime,
    "hermes",
  );
});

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
            .map((o) =>
              h(
                "option",
                { key: o.value, value: o.value, disabled: o.disabled },
                o.label,
              ),
            ),
        ),
      ),
    ModelPicker: ({ label, value }) =>
      h("div", { "data-picker": label }, `${label}: ${value || "default"}`),
    Button: ({ children, size: _size, ...props }) =>
      h("button", { type: "button", ...props }, children),
  };
}

function client(answers, snapSession = { role: "admin" }) {
  const snap = {
    status: "ready",
    url: "wss://host.example",
    session: snapSession,
    epoch: 0,
  };
  return {
    calls: [],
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
}

async function renderIdentity({ hello, runtime, restart }) {
  const { createType } = await import("./type.js");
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
  const saves = [];
  const c = client({
    hello,
    "settings.get": {
      runtime,
      model: "",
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
    models: { models: [] },
    "hermes.profiles": { profiles: [] },
    "settings.set": (params) => {
      saves.push(params);
      return { status: "active", ...(restart && { restart }) };
    },
  });
  const { SettingsTab } = createType({
    React: r.React,
    client: c,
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
  await r.render(
    h(SettingsTab, { agent: { pubkey: "d".repeat(64), name: "Po" } }),
  );
  const options = () =>
    [
      ...(r.container.querySelector('select[aria-label="Harness"]')?.options ??
        []),
    ].map((o) => [o.value, o.textContent]);
  const submit = async () => {
    const form = r.container.querySelector("form");
    await r.React.act(async () =>
      form.dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  return { r, options, saves, submit };
}

test("rendered: a save made mid-turn says it applies when the turn ends", async () => {
  const { r, saves, submit } = await renderIdentity({
    hello: OWNER_HELLO,
    runtime: "custom:opencode",
    restart: "when-idle",
  });
  await r.select("Harness", "claude");
  await submit();
  assert.equal(saves.at(-1)?.runtime, "claude");
  const status = r.container.querySelector('[role="status"]');
  assert.equal(
    status?.textContent,
    "Saved. It applies when the current turn ends.",
  );
});

test("rendered: the Harness dropdown lists the machine's custom runtimes and keeps an agent on one", async () => {
  const { r, options, saves, submit } = await renderIdentity({
    hello: OWNER_HELLO,
    runtime: "custom:opencode",
  });
  assert.deepEqual(options(), [
    ["claude", "Claude Code"],
    ["hermes", "Hermes"],
    ["antigravity", "Antigravity"],
    ["custom:opencode", "OpenCode"],
  ]);
  assert.equal(
    r.container.querySelector('select[aria-label="Harness"]').value,
    "custom:opencode",
  );
  await r.select("Harness", "claude");
  await submit();
  assert.equal(saves.at(-1).runtime, "claude");
  assert.equal(
    saves.at(-1).customRuntimes,
    true,
    "tells buzz-host this app lists custom runtimes",
  );
});

test("rendered: a harness the machine doesn't have can't be chosen, but an agent on it keeps it", async () => {
  const off = (r) =>
    [
      ...r.container.querySelectorAll('select[aria-label="Harness"] option'),
    ].flatMap((option) => (option.disabled ? [option.value] : []));
  const claude = await renderIdentity({
    hello: OWNER_HELLO,
    runtime: "claude",
  });
  assert.deepEqual(off(claude.r), ["antigravity"]);
  const antigravity = await renderIdentity({
    hello: OWNER_HELLO,
    runtime: "antigravity",
  });
  assert.deepEqual(off(antigravity.r), []);
});

test("rendered: an agent on a custom runtime the machine no longer offers still shows it, named", async () => {
  const hello = { ...OWNER_HELLO, runtimes: OWNER_HELLO.runtimes.slice(0, 3) };
  const { options } = await renderIdentity({ hello, runtime: "custom:gone" });
  assert.deepEqual(options().at(-1), [
    "custom:gone",
    "gone (not available on this machine)",
  ]);
});
