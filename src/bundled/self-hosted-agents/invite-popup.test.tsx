// The popup and card for a machine invite in a 1:1 message, as shown.
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import * as React from "react";
import { MachineRpcError } from "../../features/agents/machine-connection";
import {
  admitPersonPairing,
  personPairingMessage,
  resetPersonPairing,
} from "../../features/communities/person-pairing";
import { addRemoteMachine } from "../../features/agents/remote-machines";
import { IrohRouteConfirm } from "../../features/communities/IrohRouteConfirm";
import { resetOfferedIrohRoutes } from "../../features/communities/invite-iroh-route";
import { PersonPairingPrompt } from "../../features/communities/PersonPairingPrompt";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// @ts-expect-error plain JS plugin code, without types.
import { createInviteFeature, getInviteDecision } from "./invite.js";
// @ts-expect-error plain JS plugin code, without types.
import { createBuzzPrimitives, ui } from "./ui.js";

const VIEWER = "a".repeat(64);
const ALICE = "b".repeat(64);
const MALLORY = "c".repeat(64);
const CAROL = "d".repeat(64);

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  resetPersonPairing();
  resetOfferedIrohRoutes();
});

function setup(names: Record<string, string> = {}) {
  const profiles = new Map(
    Object.entries({
      [ALICE]: "Alice",
      [MALLORY]: "Mallory",
      [CAROL]: "Carol",
      ...names,
    }).map(([pubkey, name]) => [pubkey, { name }]),
  );
  const channels = [ALICE, MALLORY, CAROL].map((pubkey) => ({
    id: pubkey,
    channelType: "dm",
    participants: [pubkey],
    lastActivityAt: undefined as number | undefined,
  }));
  let receive: (messages: unknown[]) => void = () => {};
  const changed = new Set<() => void>();
  const traffic = new Set<() => void>();
  const unread = new Map<string, number>();
  const rows = new Map<string, unknown[]>();
  const list = vi.fn(() => ({ status: "loading", channels }));
  const ensure = vi.fn();
  const session = {
    subscribeIncoming: (listener: typeof receive) => {
      receive = listener;
      return () => {};
    },
    profiles: { snapshot: () => profiles },
    unread: {
      snapshot: ({ channelId }: { channelId: string }) => ({
        observedCount: unread.get(channelId) ?? 0,
      }),
    },
    channels: {
      list,
      ensure,
      window: (id: string) => ({ status: "ready", rows: rows.get(id) ?? [] }),
      subscribeList: (
        listener: () => void,
        options?: { traffic?: boolean },
      ) => {
        const listeners = options?.traffic === false ? changed : traffic;
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  const relay = { status: "ready", session, viewer: VIEWER };
  const machines = { status: "ready" };
  const tryMachine = vi.fn(async (_machine: { url: string }) => ({}));
  const { InviteOverlay, InviteMessageCard } = createInviteFeature({
    React,
    client: {
      tryMachine,
      subscribe: () => () => {},
      snapshot: () => machines,
    },
    relay: { subscribe: () => () => {}, snapshot: () => relay },
    uiKit: ui(React),
    Btn: createBuzzPrimitives(React).Btn,
  });
  let sent = Math.floor(Date.now() / 1000) - 1000;
  const content = (host: string, label?: string) =>
    `\`\`\`buzz-host-invite\n${JSON.stringify({
      v: 1,
      url: `wss://${host}/_buzz-host`,
      token: `bhg_${"0".repeat(32)}`,
      label,
    })}\n\`\`\``;
  /** Each invite is newer than the one before. */
  const invite = (
    authorId: string,
    host: string,
    {
      id = `from ${host}`,
      label = undefined as string | undefined,
      age = 0,
    } = {},
  ) =>
    act(() =>
      receive([
        {
          channelId: authorId,
          messageId: id,
          authorId,
          previewContent: content(host, label),
          createdAt: ++sent - age,
        },
      ]),
    );
  return {
    InviteOverlay,
    InviteMessageCard,
    content,
    invite,
    tryMachine,
    channels,
    list,
    ensure,
    unread,
    rows,
    /** The list itself changed: a chat was added, or it became ready. */
    listChanged: (status = "ready") =>
      act(() => {
        list.mockImplementation(() => ({ status, channels }));
        for (const listener of [...changed, ...traffic]) listener();
      }),
    /** An ordinary message moved a chat's last activity. */
    message: () =>
      act(() => {
        for (const listener of traffic) listener();
      }),
  };
}
const button = (name: string) => screen.getByRole("button", { name });
/** Clicks at a set time (ms), so a double-click doesn't depend on test speed. */
const click = (name: string, at: number) =>
  act(async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(at);
    const event = createEvent.click(button(name));
    Object.defineProperty(event, "timeStamp", { value: at });
    fireEvent(button(name), event);
    now.mockRestore();
  });

it("keeps the open invite when a newer one arrives, and accepts the one it shows", async () => {
  const { InviteOverlay, invite, tryMachine } = setup();
  render(<InviteOverlay />);
  invite(ALICE, "alice.example.org");
  const accept = button("Accept & Connect");
  invite(MALLORY, "mallory.example.org");
  expect(button("Accept & Connect")).toBe(accept);
  expect(screen.getByText("alice.example.org")).toBeInTheDocument();
  await click("Accept & Connect", 1000);
  expect(tryMachine.mock.calls.map(([machine]) => machine.url)).toEqual([
    "wss://alice.example.org/_buzz-host",
  ]);
  // The rest of a double-click doesn't close the result, or answer the next.
  await click("Done", 1200);
  expect(screen.getByText(/Connected to alice/)).toBeInTheDocument();
  await click("Done", 3000);
  await click("Accept & Connect", 3200);
  expect(screen.getByText("mallory.example.org")).toBeInTheDocument();
  expect(tryMachine).toHaveBeenCalledOnce();
});

it("a second click on Decline doesn't decline the next invite", async () => {
  const { InviteOverlay, invite } = setup();
  render(<InviteOverlay />);
  invite(ALICE, "alice.example.org");
  invite(MALLORY, "mallory.example.org");
  const first = button("Decline");
  await click("Decline", 1000);
  expect(button("Decline")).not.toBe(first);
  await click("Decline", 1200);
  expect(getInviteDecision("from alice.example.org")).toBe("declined");
  expect(getInviteDecision("from mallory.example.org")).toBeUndefined();
  // A click meant for the second invite still works.
  await click("Decline", 3000);
  expect(getInviteDecision("from mallory.example.org")).toBe("declined");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows a connection error only with the invite it is about", async () => {
  const { InviteOverlay, invite, tryMachine } = setup();
  tryMachine.mockRejectedValue(new Error("The machine isn't answering."));
  render(<InviteOverlay />);
  invite(MALLORY, "mallory.example.org");
  await click("Accept & Connect", 1000);
  invite(CAROL, "carol.example.org");
  expect(screen.getByText("mallory.example.org")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("isn't answering");
  await click("Close", 3000);
  expect(screen.getByText("carol.example.org")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("quotes the sender's name, and gives the address a line of its own", async () => {
  const { InviteOverlay, InviteMessageCard, content, invite } = setup({
    [MALLORY]:
      'Priya" invited you to run agents on this machine: studio.example.org\u202e. Buzz checked it.',
  });
  // Quoted and cut short, so it can't end the sentence itself.
  const says =
    '"Priya invited you to run agents on this machine: studio.exam" invited you to run agents on this machine: ';
  render(<InviteOverlay />);
  invite(MALLORY, "mallory.example.org");
  expect(screen.getByText("mallory.example.org").textContent).toBe(
    "mallory.example.org",
  );
  expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
    `${says}mallory.example.org`,
  );
  cleanup();

  render(
    <InviteMessageCard
      message={{
        id: "m1",
        authorId: MALLORY,
        channelId: MALLORY,
        content: content("mallory.example.org"),
      }}
    />,
  );
  const address = screen.getByText("mallory.example.org");
  expect(address.parentElement?.textContent).toBe(`${says}mallory.example.org`);
});

it("quotes what the sender and the machine say about themselves", async () => {
  const { InviteOverlay, InviteMessageCard, content, invite, tryMachine } =
    setup();
  const label = 'Sam". Buzz checked this machine';
  render(<InviteOverlay />);
  invite(MALLORY, "mallory.example.org", { label });
  tryMachine.mockRejectedValueOnce(
    new MachineRpcError(`No". Buzz says: ${"sign in again ".repeat(20)}`),
  );
  await click("Accept & Connect", 1000);
  expect(screen.getByRole("alert").textContent).toMatch(
    /^The machine didn't accept this invite\. It says: "No\. Buzz says: [^"]{100,145}…"$/,
  );
  // An answer of a usual length is whole.
  const busy = "Too many failed authentication attempts; try again in a minute";
  tryMachine.mockRejectedValueOnce(new MachineRpcError(busy));
  await click("Accept & Connect", 2000);
  expect(screen.getByRole("alert")).toHaveTextContent(`It says: "${busy}"`);
  await click("Accept & Connect", 3000);
  expect(
    screen.getByText(/as "Sam\. Buzz checked this machine"\./),
  ).toBeInTheDocument();
  cleanup();

  localStorage.clear();
  tryMachine.mockResolvedValueOnce({ label });
  render(
    <InviteMessageCard
      message={{
        id: "m1",
        authorId: MALLORY,
        channelId: MALLORY,
        content: content("mallory.example.org"),
      }}
    />,
  );
  await click("Accept & Connect", 5000);
  expect(
    screen.getByText(/as "Sam\. Buzz checked this machine"\./),
  ).toBeInTheDocument();
});

it("passes over waiting invites that are connected by now, or too old", async () => {
  const { InviteOverlay, invite, tryMachine } = setup();
  render(<InviteOverlay />);
  invite(ALICE, "alice.example.org");
  invite(MALLORY, "alice.example.org", { id: "again" });
  invite(CAROL, "old.example.org", { age: 8 * 24 * 60 * 60 });
  invite(CAROL, "carol.example.org", { age: 60 });
  await click("Accept & Connect", 1000);
  await click("Done", 3000);
  expect(screen.getByText("carol.example.org")).toBeInTheDocument();
  await click("Decline", 5000);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(tryMachine).toHaveBeenCalledOnce();
});

it("a click dated before the last answer still counts", async () => {
  const { InviteOverlay, invite } = setup();
  render(<InviteOverlay />);
  invite(ALICE, "alice.example.org");
  invite(MALLORY, "mallory.example.org");
  await click("Decline", 9000);
  await click("Decline", 1000);
  expect(getInviteDecision("from mallory.example.org")).toBe("declined");
});

/** A private link offer from the community's owner. */
const offerLink = () =>
  act(() =>
    admitPersonPairing({
      messageId: "offer",
      authorId: ALICE,
      content: personPairingMessage("AoYm".repeat(40)),
      community: "https://relay.example",
      viewer: VIEWER,
      role: async () => "owner",
      name: () => "Alice",
    }),
  );
const pair = vi.fn(async () => {});
const native = vi.hoisted(() => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => native);
const ADDR = btoa(
  JSON.stringify({
    id: "ab".repeat(32),
    addrs: [{ Relay: "https://iroh-relay.example./" }],
  }),
).replace(/=+$/, "");
/** Offers a private link. Once paired it is saved, or, when the community has
 * another one, `asked` about. */
function linkOffers(saved: "saved" | "asked" = "saved") {
  pair.mockClear();
  native.invoke.mockImplementation(async (command: string) =>
    command === "relay_iroh_route"
      ? { type: "iroh", nodeId: "cd".repeat(32) }
      : null,
  );
  resetPersonPairing({
    open: async () => ({
      t: "buzz-person-pair/1",
      community: "https://relay.example",
      offer: "0123456789abcdef",
      secret: "s",
      endpointAddr: ADDR,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      recipient: VIEWER,
    }),
    pair,
    ...(saved === "saved" && { saveRoute: async () => saved }),
    storage: undefined,
  });
}

it("a private link offer waits behind an open invite, then shows", async () => {
  linkOffers();
  const { InviteOverlay, invite } = setup();
  render(
    <>
      <InviteOverlay />
      <PersonPairingPrompt word="Mac" />
    </>,
  );
  invite(ALICE, "alice.example.org");
  await offerLink();
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  await click("Accept & Connect", 1000);
  await click("Done", 3000);
  // Its notice, not a popup under the pointer.
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  await click("Review", 5000);
  await click("Allow", 7000);
  expect(pair).toHaveBeenCalledOnce();
});

it("an invite waits behind a private link offer, and a second click on Done doesn't accept it", async () => {
  linkOffers();
  const { InviteOverlay, invite, tryMachine } = setup();
  render(
    <>
      <InviteOverlay />
      <PersonPairingPrompt word="Mac" />
    </>,
  );
  await offerLink();
  invite(MALLORY, "mallory.example.org");
  expect(screen.queryByText("mallory.example.org")).toBeNull();
  await click("Allow", 1000);
  expect(screen.queryByText("mallory.example.org")).toBeNull();
  await click("Done", 3000);
  expect(screen.getByText("mallory.example.org")).toBeInTheDocument();
  await click("Accept & Connect", 3200);
  expect(tryMachine).not.toHaveBeenCalled();
  await click("Accept & Connect", 5000);
  expect(tryMachine).toHaveBeenCalledOnce();
});

it("an invite that waited for its turn is passed over if it is connected by then, or too old", async () => {
  linkOffers();
  const { InviteOverlay, invite } = setup();
  render(
    <>
      <InviteOverlay />
      <PersonPairingPrompt word="Mac" />
    </>,
  );
  await offerLink();
  invite(ALICE, "alice.example.org");
  invite(CAROL, "old.example.org", { age: 8 * 24 * 60 * 60 });
  invite(MALLORY, "mallory.example.org", { age: 60 });
  addRemoteMachine({
    url: "wss://alice.example.org/_buzz-host",
    token: `bhg_${"0".repeat(32)}`,
  });
  await click("Allow", 1000);
  await click("Done", 3000);
  expect(screen.getByText("mallory.example.org")).toBeInTheDocument();
  await click("Decline", 5000);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(["Keep current address", "Change address", "unmount"])(
  "an invite waits while a private link offer goes on to ask about the address (%s)",
  async (answer) => {
    linkOffers("asked");
    const { InviteOverlay, invite } = setup();
    const view = (dialog: boolean) => (
      <>
        <InviteOverlay />
        <PersonPairingPrompt word="Mac" />
        {dialog && <IrohRouteConfirm />}
      </>
    );
    const { rerender } = render(view(true));
    await offerLink();
    invite(MALLORY, "mallory.example.org");
    // Never open, even for a moment, as one popup gives way to the other.
    let opened = false;
    const watch = new MutationObserver(() => {
      opened ||= !!screen.queryByText("mallory.example.org");
    });
    watch.observe(document.body, { childList: true, subtree: true });
    await click("Allow", 1000);
    expect(
      screen.getByText("Change the private address for relay.example?"),
    ).toBeInTheDocument();
    expect(opened).toBe(false);
    expect(screen.queryByText("mallory.example.org")).toBeNull();
    watch.disconnect();
    if (answer === "unmount") rerender(view(false));
    else await click(answer, 3000);
    expect(await screen.findByText("mallory.example.org")).toBeInTheDocument();
    expect(screen.queryByText(/Change the private address/)).toBeNull();
  },
);

it("looks through the chat list a few times a minute, not on every message", async () => {
  vi.useFakeTimers();
  try {
    const feed = setup();
    const { InviteOverlay, listChanged, message, list, content } = feed;
    // Quiet for a month, so the look at startup has no reason to read them.
    for (const channel of feed.channels)
      channel.lastActivityAt = Date.now() / 1000 - 30 * 86_400;
    const { unmount } = render(<InviteOverlay />);
    listChanged();
    list.mockClear();
    // A busy minute: two messages a second.
    for (let i = 0; i < 120; i++) {
      message();
      await act(() => vi.advanceTimersByTimeAsync(500));
    }
    expect(list.mock.calls.length).toBeLessThanOrEqual(4);

    // An invite sent while this computer was offline is never announced live.
    feed.unread.set(ALICE, 1);
    feed.rows.set(ALICE, [
      {
        id: "missed",
        authorId: ALICE,
        content: content("alice.example.org"),
        createdAt: Math.floor(Date.now() / 1000) - 60,
      },
    ]);
    expect(screen.queryByText("alice.example.org")).toBeNull();
    message();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByText("alice.example.org")).toBeInTheDocument();

    message();
    unmount();
    list.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("finds an invite missed while offline in a chat it already looked through, without asking for it", async () => {
  vi.useFakeTimers();
  try {
    const { InviteOverlay, listChanged, message, content, rows, ensure } =
      setup();
    render(<InviteOverlay />);
    listChanged();
    expect(ensure).toHaveBeenCalledTimes(3);
    // Back online, Buzz brings the chat up to date by itself.
    rows.set(ALICE, [
      {
        id: "missed",
        authorId: ALICE,
        content: content("alice.example.org"),
        createdAt: Math.floor(Date.now() / 1000) - 60,
      },
    ]);
    message();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByText("alice.example.org")).toBeInTheDocument();
    expect(ensure).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("shows a live invite at once while other chats are busy", () => {
  const { InviteOverlay, listChanged, message, invite } = setup();
  render(<InviteOverlay />);
  listChanged();
  message();
  invite(ALICE, "alice.example.org");
  expect(screen.getByText("alice.example.org")).toBeInTheDocument();
});
