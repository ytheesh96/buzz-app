// Reminders on top of a self-hosted agent's Attention tab, as shown.
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error plain JS plugin code, without types.
import { createWaiting } from "./waiting.js";

afterEach(cleanup);

const AGENT = "b".repeat(64);
const timer = (over: Record<string, unknown> = {}) => ({
  id: "w1",
  kind: "wakeup",
  scopeKey: "s1",
  sessionId: "sess1",
  prompt: "Check the build",
  recurring: false,
  nextFireAt: Date.now() + 5 * 60_000,
  ...over,
});
const weekdays = timer({
  id: "c1",
  kind: "cron",
  cron: "0 9 * * 1-5",
  recurring: true,
  prompt: "Summarise the release channel",
  channelId: "chan1",
  nextFireAt: Date.now() + 3 * 3600_000,
});

function mount(call: (method: string, params: unknown) => unknown) {
  const open = vi.fn();
  const { Reminders, useReminders } = createWaiting({
    React,
    client: { call: async (m: string, p: unknown) => call(m, p) },
    ctx: {
      navigation: { open },
      reflect: {
        get: () => ({
          snapshot: () => ({
            status: "ready",
            viewer: "a".repeat(64),
            origin: "wss://relay.test",
          }),
        }),
      },
    },
  });
  const Shown = () =>
    React.createElement(Reminders, { reminders: useReminders(AGENT) });
  render(React.createElement(Shown));
  return open;
}
const rows = () => screen.getAllByRole("button", { expanded: false });

it("lists wake-ups soonest first, in words, and opens the chat one runs in", async () => {
  const open = mount(() => ({ timers: [weekdays, timer()] }));
  await screen.findByText("Check the build");
  expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual([
    "Check the build, One time, in 5 min",
    "Summarise the release channel, Weekdays at 09:00, in 3 hr",
  ]);
  await userEvent.click(rows()[1] as HTMLElement);
  await userEvent.click(
    await screen.findByRole("button", { name: "its chat" }),
  );
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ channelId: "chan1" }),
  );
});

it("shortens a long prompt in a row's spoken name, and has all of it inside", async () => {
  const prompt = `Check the build ${"and then the next one ".repeat(20)}`;
  mount(() => ({ timers: [timer({ prompt })] }));
  await screen.findByText("One time");
  const [row] = rows();
  expect(row).toHaveAccessibleName(
    /^Check the build .{40,64}…, One time, in 5 min$/,
  );
  expect(row).toHaveTextContent(prompt.trim());
  // The spoken name replaces that text, so the open row says all of it.
  await userEvent.click(row as HTMLElement);
  expect(await screen.findByText(/^Full prompt: /)).toHaveTextContent(
    prompt.trim(),
  );
});

it("says a wake-up that outlived its agent's restart will still be delivered", async () => {
  mount(() => ({
    timers: [timer({ lost: true, nextFireAt: Date.now() - 5 * 60_000 })],
  }));
  expect(
    await screen.findByText("Agent restarted · Buzz will deliver it"),
  ).toBeInTheDocument();
  expect(screen.getByText("Late")).toBeInTheDocument();
});

it("asks before cancelling, stays open with the reason on failure, and then refreshes the list", async () => {
  let timers = [timer()];
  let fail = true;
  const cancelled = vi.fn();
  mount((method, params) => {
    if (method === "timers.list") return { timers };
    cancelled(params);
    if (fail) throw new Error("The agent is busy");
    timers = [];
    return { cancelled: true, heldByClaude: true };
  });
  await screen.findByText("Check the build");
  await userEvent.click(rows()[0] as HTMLElement);
  const ask = async () => {
    await userEvent.click(
      await screen.findByRole("button", { name: "Cancel wake-up" }),
    );
    return within(await screen.findByRole("alertdialog"));
  };
  await userEvent.click(
    (await ask()).getByRole("button", { name: "Keep wake-up" }),
  );
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(cancelled).not.toHaveBeenCalled();

  const dialog = await ask();
  const confirm = () =>
    userEvent.click(dialog.getByRole("button", { name: "Cancel wake-up" }));
  await confirm();
  expect(await dialog.findByRole("alert")).toHaveTextContent(
    "The agent is busy",
  );
  fail = false;
  await confirm();
  // The last one is gone; the section stays to say so.
  expect(await screen.findByText(/^Cancelled\./)).toBeInTheDocument();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  // Claude can't forget it, so the owner hears what happens if it fires.
  expect(screen.getByText(/Buzz stops that turn/)).toBeInTheDocument();
  // Its button went away with it, so the keyboard lands on the section.
  await waitFor(() =>
    expect(
      screen.getByRole("heading", { name: "Reminders it set for itself" }),
    ).toHaveFocus(),
  );
  expect(cancelled).toHaveBeenLastCalledWith({
    pubkey: AGENT,
    scopeKey: "s1",
    sessionId: "sess1",
    id: "w1",
  });
});

it("shows nothing on a machine that can't list them, or when there are none", async () => {
  const call = vi.fn((): unknown => {
    throw new Error("Unknown method timers.list");
  });
  mount(call);
  await waitFor(() => expect(call).toHaveBeenCalled());
  await act(async () => {});
  expect(document.body).toHaveTextContent("");
  cleanup();
  mount(() => ({ timers: [] }));
  await act(async () => {});
  expect(document.body).toHaveTextContent("");
});

it("says why it can't read them when its machine is offline", async () => {
  mount(() => {
    throw new Error("connect ECONNREFUSED");
  });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Its machine didn’t answer.",
  );
});
