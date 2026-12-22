import { cleanup, render, screen, within } from "@testing-library/react";
import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
// Local patch: buzz-host's Attention tab over this plugin's `attentionTab`.
// @ts-expect-error Self-hosted Agents is untyped plugin JS.
import { createAttention } from "../self-hosted-agents/attention.js";
import { apply } from "./index";

afterEach(cleanup);

const viewer = "f".repeat(64);
const origin = "https://example.com";
const community = { origin, viewer, scope: `${origin}:${viewer}` };
const channel = "11111111-1111-1111-1111-111111111111";
const pubkey = "a".repeat(64);
const now = Math.floor(Date.now() / 1000);

/** buzz-host's `attention.view` for one agent: a watch with a message
 * filter, a past check-in, and Attention on. */
const view = {
  enabled: true,
  queued: 0,
  inFlight: [],
  record: {
    attention: {
      "interest/release": {
        slug: "interest/release",
        modifiedAt: 1,
        value: { type: "interest", instructions: "Keep releases moving." },
      },
      "watch/discussion": {
        slug: "watch/discussion",
        modifiedAt: 1,
        value: {
          type: "event",
          name: "Discussion",
          classifier: {
            questions: { ready: { question: "Is the release ready?" } },
          },
          interest_id: "release",
          enabled: true,
          channels: [channel],
          channel,
        },
      },
    },
    timers: {},
  },
  history: [
    {
      id: "wake-1",
      type: "timer",
      slug: "timer/daily",
      outcome: "ok",
      at: now - 120,
    },
  ],
};

const agentsHere = { status: "ready", running: [] };

/** Buzz's watching plugin applied with its stand-in provider captured, and
 * buzz-host's tab built over it, as Self-hosted Agents builds it. */
function hostedTab() {
  const provided = new Map<string, unknown>();
  const list = { channels: [] };
  const connection = {
    status: "ready",
    ...community,
    session: {
      channels: {
        ensureList() {},
        subscribeList: () => () => {},
        list: () => list,
      },
    },
  };
  apply({
    effect: () => {},
    provide: (name: string, value: unknown) => provided.set(name, value),
    agents: {
      controlAttention: vi.fn(),
      registerTab: vi.fn(),
      presentWatch: () => undefined,
      snapshot: () => agentsHere,
      subscribe: () => () => {},
      save: vi.fn(),
      classifier: () => "available" as const,
      hostedAttention: () => undefined,
    },
    relay: { snapshot: () => connection, subscribe: () => () => {} },
    navigation: {},
  } as never);
  const calls: string[] = [];
  const client = {
    call: async (method: string) => {
      calls.push(method);
      if (method === "attention.view") return view;
      if (method === "timers.list")
        return {
          timers: [
            {
              id: "t1",
              kind: "cron",
              cron: "0 9 * * *",
              recurring: true,
              prompt: "Morning check",
              nextFireAt: Date.now() + 3_600_000,
            },
          ],
        };
      throw new Error(`Unknown method ${method}`);
    },
  };
  const Icon = () => null;
  const Btn = (props: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", { type: "button", ...props });
  const ctx = { reflect: { get: (name: string) => provided.get(name) } };
  const { AttentionTab } = createAttention({
    React,
    client,
    ctx,
    Icon,
    Btn,
  });
  return { AttentionTab, calls };
}

it("renders a buzz-host agent's Attention through the provided tab", async () => {
  const { AttentionTab, calls } = hostedTab();
  render(
    React.createElement(AttentionTab, {
      agent: {
        key: "buzz-host:a",
        pubkey,
        name: "Ada",
        owner: viewer,
        relay: origin,
      },
    }),
  );
  // Buzz's tab over the source: the agent's Interest and its watch.
  expect(await screen.findByRole("heading", { name: "release" })).toBeTruthy();
  // buzz-host runs no message filters, and the tab says so.
  expect(
    screen.getByText(
      "This computer can't run message filters, so every message in these channels wakes the agent.",
    ),
  ).toBeTruthy();
  // buzz-host's own sections beside it: its timers and past check-ins.
  const waiting = await screen.findByRole("region", {
    name: "Scheduled wake-ups",
  });
  expect(await within(waiting).findByText(/Every day at 09:00/)).toBeTruthy();
  expect(screen.getByText("Recent check-ins")).toBeTruthy();
  expect(
    screen.getByText(/Scheduled check-in timer\/daily · done/),
  ).toBeTruthy();
  expect(calls).toContain("attention.view");
  expect(calls).toContain("timers.list");
});
