import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
function hostedTab({ answer = view as unknown, reminders = true } = {}) {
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
      if (method === "attention.view") {
        if (answer instanceof Error) throw answer;
        return answer;
      }
      // Every edit here deletes what it watches for.
      if (method === "attention.change")
        return { ...view, record: { attention: {}, timers: {} } };
      if (method === "timers.list")
        return {
          timers: reminders
            ? [
                {
                  id: "t1",
                  kind: "cron",
                  cron: "0 9 * * *",
                  recurring: true,
                  prompt: "Morning check",
                  nextFireAt: Date.now() + 3_600_000,
                },
              ]
            : [],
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

const agent = {
  key: "buzz-host:a",
  pubkey,
  name: "Ada",
  owner: viewer,
  relay: origin,
};

it("renders a buzz-host agent's Attention through the provided tab", async () => {
  const { AttentionTab, calls } = hostedTab();
  render(<AttentionTab agent={agent} />);
  // Buzz's tab over the source: the agent's Interest and its watch.
  const watching = await screen.findByRole("region", { name: "Watching for" });
  expect(
    await within(watching).findByRole("heading", { name: "release" }),
  ).toBeVisible();
  // buzz-host runs no message filters, and the tab says so.
  expect(
    screen.getByText(
      "This computer can't run message filters, so every message in these channels wakes the agent.",
    ),
  ).toBeVisible();
  // buzz-host's own sections around it: the agent's reminders first, then
  // what it watches, then past check-ins.
  const waiting = screen.getByRole("region", {
    name: "Reminders it set for itself",
  });
  expect(within(waiting).getByText(/Every day at 09:00/)).toBeVisible();
  const recent = screen.getByRole("region", { name: "Recent check-ins" });
  expect(
    within(recent).getByText(/Scheduled check-in timer\/daily · done/),
  ).toBeInTheDocument();
  const { DOCUMENT_POSITION_FOLLOWING: after } = Node;
  expect(waiting.compareDocumentPosition(watching) & after).toBeTruthy();
  expect(watching.compareDocumentPosition(recent) & after).toBeTruthy();
  // The switch is in Settings, and the radar only on the empty screen.
  expect(screen.queryByRole("switch")).toBeNull();
  expect(
    screen.queryByRole("region", { name: "Attention settings" }),
  ).toBeNull();
  expect(calls).toContain("attention.view");
  expect(calls).toContain("timers.list");
});

const empty = { ...view, record: { attention: {}, timers: {} }, history: [] };

it("has one empty screen, and none beside a reminder", async () => {
  const first = hostedTab({ answer: empty, reminders: false });
  const { unmount } = render(<first.AttentionTab agent={agent} />);
  expect(await screen.findAllByRole("heading")).toHaveLength(1);
  unmount();
  const second = hostedTab({ answer: empty });
  render(<second.AttentionTab agent={agent} />);
  expect(
    await screen.findByRole("region", { name: "Reminders it set for itself" }),
  ).toBeVisible();
  expect(screen.queryByRole("region", { name: "Watching for" })).toBeNull();
  // One section heading and the reminder's own row, and no empty screen.
  expect(screen.getAllByRole("heading")).toHaveLength(2);
});

it("says when Attention is off and where to turn it on", async () => {
  const off = hostedTab({
    answer: { ...empty, enabled: false },
    reminders: false,
  });
  const { unmount } = render(<off.AttentionTab agent={agent} />);
  expect(await screen.findByText("Attention is off")).toBeVisible();
  expect(screen.getByText(/under Settings/)).toBeVisible();
  unmount();
  const kept = hostedTab({ answer: { ...view, enabled: false } });
  render(<kept.AttentionTab agent={agent} />);
  expect(await screen.findByText(/none of this wakes Ada/)).toBeVisible();
});

it("says once why nothing shows on an offline machine", async () => {
  const { AttentionTab } = hostedTab({ answer: new Error("ECONNREFUSED") });
  render(<AttentionTab agent={agent} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Its machine didn’t answer.",
  );
  expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
});

it("keeps the keyboard in the panel when the last Interest is deleted", async () => {
  const { AttentionTab } = hostedTab();
  const { container } = render(<AttentionTab agent={agent} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Interest status for release" }),
  );
  await userEvent.click(
    await screen.findByRole("menuitem", { name: /Delete/ }),
  );
  const dialog = await screen.findByRole("alertdialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Watching for" })).toBeNull(),
  );
  await waitFor(() =>
    expect(container).toContainElement(document.activeElement as HTMLElement),
  );
});
