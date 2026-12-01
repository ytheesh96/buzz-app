// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as corePlugin from "../../plugins/remote-agents/plugin.js";
import * as sharingPlugin from "../../plugins/sharing/plugin.js";
import {
  addRemoteMachine,
  resetRemoteMachinesCache,
  SELF_HOSTED_TYPE_KEY,
} from "../features/agents/remote-machines";
import { parseOpenTarget } from "../features/navigation/targets";
import type { PluginModule } from "../plugins/api";

type Json = Record<string, unknown>;
type Message = {
  id: string;
  channelId: string;
  authorId: string;
  content: string;
};
type Dm = {
  people: unknown[];
  send: ReturnType<typeof vi.fn>;
  fail?: boolean;
};

/** A buzz-host that answers each WebSocket request from `handlers`. */
function stubHost(handlers: Record<string, (params: Json) => unknown>) {
  const calls: { method: string; params: Json }[] = [];
  class FakeSocket {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readyState = 1;
    constructor(_url: string) {
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) {
      const { id, method, params } = JSON.parse(raw);
      calls.push({ method, params });
      const handler = handlers[method];
      const reply = handler
        ? { id, result: handler(params) }
        : { id, error: `unhandled ${method}` };
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(reply) }));
    }
    close() {}
  }
  vi.stubGlobal("WebSocket", FakeSocket);
  return calls;
}

/** The shared client facade Host Sharing receives from Self-hosted Agents. */
function stubClient(handlers: Record<string, (params: Json) => unknown>) {
  const calls: { method: string; params: Json }[] = [];
  const snapshot = Object.freeze({
    status: "online",
    url: "wss://omarchy.example.org/_buzz-host",
    machineId: "machine-1",
    epoch: 0,
  });
  const client = {
    async call(method: string, params: Json = {}) {
      calls.push({ method, params });
      const handler = handlers[method];
      if (!handler) throw new Error(`unhandled ${method}`);
      return handler(params);
    },
    snapshot: () => snapshot,
    subscribe: () => () => {},
  };
  return { calls, client };
}

/** Applies one plugin and mounts its Settings card or inline invite card. */
async function mountPlugin(
  pluginModule: PluginModule,
  {
    client,
    dm,
    withRelay = false,
    invite,
  }: {
    client?: unknown;
    dm?: Dm;
    withRelay?: boolean;
    invite?: Message;
  } = {},
) {
  const open = vi.fn();
  let Card: React.ComponentType | undefined;
  let InviteMessageCard: React.ComponentType<{ message: Message }> | undefined;
  const noop = () => {};
  const sender = "ab".repeat(32);
  const snapshot = {
    status: "ready",
    viewer: "cd".repeat(32),
    session: {
      directMessages: {
        available: Boolean(dm),
        people: async () => ({ people: dm?.people ?? [] }),
        open: async () => {
          if (dm?.fail) throw new Error("Relay unavailable");
          return "dm-1";
        },
      },
      messages: { send: dm?.send },
      channels: {
        list: () => ({
          channels: [{ id: "dm-1", channelType: "dm", participants: [sender] }],
        }),
        subscribeList: () => noop,
      },
      profiles: {
        snapshot: () => new Map([[sender, { name: "Sender" }]]),
        subscribe: () => noop,
        ensure: async () => {},
      },
    },
  };
  const relay =
    dm || withRelay
      ? { subscribe: () => noop, snapshot: () => snapshot }
      : undefined;
  const base = {
    react: React,
    effect: noop,
    provide: noop,
    navigation: { open },
    reflect: { get: (key: string) => (key === "relay" ? relay : undefined) },
    settingsCards: {
      register: (card: { component: React.ComponentType }) => {
        Card = card.component;
      },
    },
  } as Record<string, unknown>;
  function makeScope(extra: Record<string, unknown> = {}) {
    return new Proxy(
      { ...base, ...extra },
      {
        get: (target, key: string) =>
          key in target
            ? target[key]
            : new Proxy(noop, { get: () => noop, apply: () => undefined }),
      },
    );
  }
  base.inject = (
    services: string[],
    callback: (scope: Record<string, unknown>) => void,
  ) => {
    if (services.includes("buzzHostClient")) {
      if (client) callback(makeScope({ buzzHostClient: client }));
    } else if (services.includes("conversation")) {
      callback(
        makeScope({
          conversation: {
            registerMessage: (contribution: {
              component: React.ComponentType<{ message: Message }>;
            }) => {
              InviteMessageCard = contribution.component;
            },
          },
        }),
      );
    } else if (services.includes("pages")) {
      callback(makeScope({ pages: { registerOverlay: noop } }));
    }
  };
  await pluginModule.apply(makeScope() as never);
  if (invite) {
    if (!InviteMessageCard)
      throw new Error("the plugin registered no inline invite card");
    render(<InviteMessageCard message={invite} />);
  } else {
    if (!Card) throw new Error("the plugin registered no Settings card");
    render(<Card />);
  }
  return { open };
}

const hello = (extra: Json = {}) => ({
  host: "omarchy",
  role: "admin",
  runtimes: [
    { title: "Claude", available: true },
    { title: "Codex", available: true },
    { title: "Gemini", available: false },
  ],
  runners: [{ title: "Docker", available: true }],
  publicGuestUrl: "wss://omarchy.example.org/_buzz-host",
  ...extra,
});
const token = (extra: Json) => ({
  id: "t1",
  label: "Anu",
  role: "guest",
  maxAgents: 2,
  maxConcurrency: 2,
  agentCount: 0,
  allowedRuntimes: ["claude"],
  ...extra,
});

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetRemoteMachinesCache();
});

it("keeps the Self-hosted Agents card link-only with no machine status or polling", async () => {
  addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org/_buzz-host",
  });
  const calls = stubHost({});
  const { open } = await mountPlugin(corePlugin);
  expect(
    screen.getByText(
      "Connect and manage the machines that run your self-hosted agents in Agent setup.",
    ),
  ).toBeVisible();
  expect(screen.queryByText("Online")).toBeNull();
  expect(screen.queryByText("Offline")).toBeNull();
  expect(screen.queryByText("Shared access")).toBeNull();
  expect(screen.queryByLabelText(/Server/)).toBeNull();
  expect(screen.queryByLabelText(/Access token/)).toBeNull();
  expect(calls).toEqual([]);
  await userEvent.click(
    screen.getByRole("button", { name: "Manage machines" }),
  );
  expect(open).toHaveBeenCalledWith({
    version: 1,
    kind: "settings",
    section: "agents",
    provider: SELF_HOSTED_TYPE_KEY,
  });
  expect(() => parseOpenTarget(open.mock.calls[0]?.[0])).not.toThrow();
});

it("lists Host Sharing guest invites as readable rows and hides admin tokens and revoked invites", async () => {
  addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org/_buzz-host",
  });
  const tokens = [
    token({ id: "a", label: "Anu", agentCount: 1 }),
    token({
      id: "b",
      label: "Ben",
      ownerPubkey: "ab".repeat(32),
      allowHostDesktop: true,
    }),
    token({ id: "c", label: "Cy" }),
    token({ id: "d", label: "Dee", revokedAt: 1 }),
    token({ id: "e", label: "Admin token", role: "admin" }),
  ];
  const { client } = stubClient({
    hello: () => hello(),
    "tokens.list": () => ({ tokens }),
  });
  await mountPlugin(sharingPlugin, { client });
  expect(await screen.findByText("Anu")).toBeVisible();
  expect(screen.getByText("1/2 agents · Sandboxed · In use")).toBeVisible();
  expect(
    screen.getByText("0/2 agents · Trusted host access · Invited via Buzz DM"),
  ).toBeVisible();
  expect(
    screen.getByText("0/2 agents · Sandboxed · Not used yet"),
  ).toBeVisible();
  expect(screen.queryByText("Admin token")).toBeNull();
  expect(screen.queryByText("Dee")).toBeNull();
  await userEvent.click(
    screen.getByRole("button", { name: "Show revoked invites (1)" }),
  );
  expect(screen.getByText(/Dee · 0\/2 agents · revoked/)).toBeVisible();
});

it("revokes a Host Sharing invite", async () => {
  addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org/_buzz-host",
  });
  let tokens = [token({ id: "a", label: "Anu" })];
  const { calls, client } = stubClient({
    hello: () => hello(),
    "tokens.list": () => ({ tokens }),
    "tokens.revoke": ({ id }) => {
      tokens = tokens.map((item) =>
        item.id === id ? { ...item, revokedAt: 1 } : item,
      );
      return {};
    },
  });
  await mountPlugin(sharingPlugin, { client });
  await userEvent.click(
    await screen.findByRole("button", { name: "Revoke Anu" }),
  );
  await waitFor(() =>
    expect(calls.some((call) => call.method === "tokens.revoke")).toBe(true),
  );
  expect(
    await screen.findByRole("button", { name: "Show revoked invites (1)" }),
  ).toBeVisible();
});

it("denies Host Sharing admin controls to guests", async () => {
  addRemoteMachine({
    name: "Friend's",
    url: "wss://friend.example.org/_buzz-host",
    token: "bhg_x",
  });
  const { calls, client } = stubClient({
    hello: () => hello({ role: "guest", label: "Me" }),
  });
  await mountPlugin(sharingPlugin, { client });
  expect(
    await screen.findByText(/Only the machine's admin can invite people/),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "+ Invite" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Revoke/ })).toBeNull();
  expect(calls.some((call) => call.method.startsWith("tokens."))).toBe(false);
});

it("creates a Host Sharing token and sends its invite in a Buzz DM", async () => {
  addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org/_buzz-host",
  });
  const send = vi.fn(() => "event-1");
  const { calls, client } = stubClient({
    hello: () => hello(),
    "tokens.list": () => ({ tokens: [] }),
    "tokens.create": (params) => ({
      token: "bhg_0123456789abcdef",
      inviteUrl:
        "wss://omarchy.example.org/_buzz-host#token=bhg_0123456789abcdef",
      record: { label: params.label },
    }),
  });
  await mountPlugin(sharingPlugin, {
    client,
    dm: {
      people: [{ pubkey: "cd".repeat(32), name: "Anu", username: "anu" }],
      send,
    },
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "+ Invite" }),
  );
  expect(
    screen.getByText("Limits & permissions").closest("details"),
  ).not.toHaveAttribute("open");
  await userEvent.click(await screen.findByRole("button", { name: /^Anu/ }));
  await userEvent.click(screen.getByRole("button", { name: "Send Invite" }));
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(
    calls.find((call) => call.method === "tokens.create")?.params,
  ).toMatchObject({
    label: "Anu",
    ownerPubkey: "cd".repeat(32),
    maxAgents: 2,
    maxConcurrency: 2,
    allowHostDesktop: false,
    allowSandboxDesktop: true,
  });
  expect(send).toHaveBeenCalledWith(
    "dm-1",
    expect.stringContaining("```buzz-host-invite"),
  );
  expect(await screen.findByText(/Invite sent to Anu in Buzz/)).toBeVisible();
});

it("keeps the created Host Sharing link available when DM delivery fails", async () => {
  addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org/_buzz-host",
  });
  const send = vi.fn();
  const { calls, client } = stubClient({
    hello: () => hello(),
    "tokens.list": () => ({ tokens: [] }),
    "tokens.create": (params) => ({
      token: "bhg_fedcba9876543210",
      inviteUrl:
        "wss://omarchy.example.org/_buzz-host#token=bhg_fedcba9876543210",
      record: { label: params.label },
    }),
  });
  await mountPlugin(sharingPlugin, {
    client,
    dm: {
      people: [{ pubkey: "cd".repeat(32), name: "Anu", username: "anu" }],
      send,
      fail: true,
    },
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "+ Invite" }),
  );
  await userEvent.click(await screen.findByRole("button", { name: /^Anu/ }));
  await userEvent.click(screen.getByRole("button", { name: "Send Invite" }));
  expect(await screen.findByText(/sending it failed/)).toBeVisible();
  expect(calls.some((call) => call.method === "tokens.create")).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Invite link")).toHaveValue(
    "wss://omarchy.example.org/_buzz-host#token=bhg_fedcba9876543210",
  );
  expect(
    screen.getByRole("button", { name: "Copy invite link" }),
  ).toBeVisible();
});

it("accepts a passive invite with Self-hosted Agents while Host Sharing is disabled", async () => {
  const calls = stubHost({
    auth: () => ({}),
    hello: () => hello({ role: "guest", label: "Me" }),
  });
  const viewer = "cd".repeat(32);
  const content = [
    "Self-hosted Agents invite",
    "",
    "```buzz-host-invite",
    JSON.stringify({
      v: 1,
      url: "wss://omarchy.example.org/_buzz-host",
      token: "bhg_0123456789abcdef",
      label: "Anu",
      ownerPubkey: viewer,
    }),
    "```",
  ].join("\n");
  // Only the core plugin is applied: Host Sharing contributes nothing here.
  await mountPlugin(corePlugin, {
    withRelay: true,
    invite: {
      id: "invite-1",
      channelId: "dm-1",
      authorId: "ab".repeat(32),
      content,
    },
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "Accept & Connect" }),
  );
  expect(await screen.findByText(/Connected to .* as Me/)).toBeVisible();
  expect(calls.map(({ method }) => method)).toEqual(
    expect.arrayContaining(["auth", "hello"]),
  );
  expect(localStorage.getItem("local.buzz-host.url")).toBe(
    "wss://omarchy.example.org/_buzz-host",
  );
  expect(localStorage.getItem("local.buzz-host.token")).toBe(
    "bhg_0123456789abcdef",
  );
  const decisions = JSON.parse(
    localStorage.getItem("local.buzz-host.invite-state.v1") ?? "{}",
  );
  expect(decisions["invite-1"]?.status).toBe("accepted");
});
