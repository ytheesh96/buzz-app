// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as corePlugin from "./self-hosted-agents";
import {
  addRemoteMachine,
  resetRemoteMachinesCache,
} from "../features/agents/remote-machines";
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
  } else if (Card) {
    render(<Card />);
  }
  return { open, hasCard: Boolean(Card) };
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

it("registers no Self-hosted Agents Settings card and polls no machine on load", async () => {
  addRemoteMachine({
    name: "Omarchy",
    url: "wss://omarchy.example.org/_buzz-host",
  });
  const calls = stubHost({});
  const { hasCard } = await mountPlugin(corePlugin);
  // Machines are managed on Buzz's Machines page now.
  expect(hasCard).toBe(false);
  expect(calls).toEqual([]);
});

it("accepts a passive invite with Self-hosted Agents", async () => {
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
  expect(await screen.findByText(/Connected to .* as "Me"/)).toBeVisible();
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

it("calls an invite's unverified machine unverified, not the friend's host", async () => {
  const node = "cd".repeat(32);
  const endpointAddr = btoa(
    JSON.stringify({ id: node, addrs: [{ Ip: "192.0.2.7:4433" }] }),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const iroh = { type: "iroh" as const, nodeId: node, endpointAddr };
  const token = "bhg_0123456789abcdef";
  // Saved over the invite's iroh route alone: only that route vouches for it.
  addRemoteMachine({
    name: `Unverified machine (node ${node.slice(0, 8)}…)`,
    url: "",
    token,
    role: "guest",
    routes: [iroh],
    unverified: true,
  });
  const content = [
    "Self-hosted Agents invite",
    "",
    "```buzz-host-invite",
    JSON.stringify({
      v: 1,
      url: "wss://omarchy.example.org/_buzz-host",
      token,
      routes: [iroh],
    }),
    "```",
  ].join("\n");
  await mountPlugin(corePlugin, {
    withRelay: true,
    invite: {
      id: "invite-2",
      channelId: "dm-1",
      authorId: "ab".repeat(32),
      content,
    },
  });
  expect(
    await screen.findByText(
      `Connected to an unverified machine (node ${node.slice(0, 8)}…, via private link).`,
    ),
  ).toBeVisible();
  expect(screen.queryByText(/Connected to omarchy\.example\.org/)).toBeNull();
});
