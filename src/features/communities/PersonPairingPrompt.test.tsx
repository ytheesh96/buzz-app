// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
}));

import {
  admitPersonPairing,
  personPairing,
  personPairingMessage,
  resetPersonPairing,
} from "./person-pairing";
import { PersonPairingPrompt } from "./PersonPairingPrompt";

const OWNER = "a".repeat(64);
const MEMBER = "b".repeat(64);
const NOW = Date.now();

const pair = vi.fn(async (_endpointAddr: string, _secret: string) => {});

let offerId: string;

beforeEach(() => {
  pair.mockClear();
  offerId = "0123456789abcdef";
  resetPersonPairing({
    open: async () => ({
      t: "buzz-person-pair/1",
      community: "https://relay.example",
      offer: offerId,
      secret: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
      endpointAddr: "eyJpZCI6ImFiYyJ9",
      expiresAt: Math.floor(NOW / 1000) + 3600,
      recipient: MEMBER,
    }),
    pair,
    saveRoute: async () => "saved",
    now: () => Date.now(),
    storage: undefined,
  });
});
afterEach(() => {
  cleanup();
  resetPersonPairing();
});

async function offerFromOwner(id = offerId) {
  offerId = id;
  await act(() =>
    admitPersonPairing({
      messageId: "m1",
      authorId: OWNER,
      content: personPairingMessage("AoYm".repeat(40)),
      community: "https://relay.example",
      viewer: MEMBER,
      role: async () => "owner",
      name: () => "Alex",
    }),
  );
}

it("shows nothing until an offer arrives", () => {
  const { container } = render(<PersonPairingPrompt word="Mac" />);
  expect(container.innerHTML).toBe("");
});

it("asks with the fixed wording, focus on Not now", async () => {
  render(<PersonPairingPrompt word="Mac" />);
  await offerFromOwner();
  expect(
    await screen.findByText(
      "Allow a private link from the owner of relay.example?",
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      'Buzz on this Mac will use it to reach the community. The owner\'s profile name is "Alex".',
    ),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Not now" }),
    ),
  );
  expect(pair).not.toHaveBeenCalled();
});

it("says PC on Windows and Linux", async () => {
  render(<PersonPairingPrompt word="PC" />);
  await offerFromOwner();
  expect(await screen.findByText(/^Buzz on this PC/)).toBeTruthy();
});

it("Not now hides it behind a notice that opens it again", async () => {
  render(<PersonPairingPrompt word="Mac" />);
  await offerFromOwner();
  fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  const notice = screen.getByTestId("person-pairing-notice");
  expect(notice.textContent).toContain(
    "For this Mac, from the owner of relay.example.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  expect(
    await screen.findByText(
      "Allow a private link from the owner of relay.example?",
    ),
  ).toBeTruthy();
  expect(screen.queryByTestId("person-pairing-notice")).toBeNull();
});

it("Allow connects and confirms", async () => {
  render(<PersonPairingPrompt word="Mac" />);
  await offerFromOwner();
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
  });
  expect(await screen.findByText("Connected")).toBeTruthy();
  expect(pair).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.queryByText("Connected")).toBeNull();
});

it("Dismiss closes the notice", async () => {
  render(<PersonPairingPrompt word="Mac" />);
  await offerFromOwner();
  fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByTestId("person-pairing-notice")).toBeNull();
  expect(pair).not.toHaveBeenCalled();
});

it("a double-click on Dismiss dismisses one offer, not the next one too", async () => {
  const user = userEvent.setup();
  render(<PersonPairingPrompt word="Mac" />);
  await offerFromOwner("1".repeat(16));
  await offerFromOwner("2".repeat(16));
  await user.click(await screen.findByRole("button", { name: "Not now" }));
  expect(personPairing.snapshot().later).toHaveLength(2);
  const first = screen.getByRole("button", { name: "Dismiss" });
  await user.click(first);
  const next = screen.getByRole("button", { name: "Dismiss" });
  expect(next).not.toBe(first);
  await user.click(next);
  expect(personPairing.snapshot().later).toHaveLength(1);
  // A click meant for the second notice still works.
  await new Promise((resolve) => setTimeout(resolve, 650));
  await user.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(personPairing.snapshot().later).toHaveLength(0);
});

it("a new offer waits behind Try again, so neither a click nor Enter can allow it", async () => {
  const user = userEvent.setup();
  pair.mockRejectedValueOnce(new Error("timed out"));
  pair.mockRejectedValueOnce(new Error("timed out"));
  render(<PersonPairingPrompt word="Mac" />);
  await offerFromOwner("1".repeat(16));
  await user.click(await screen.findByRole("button", { name: "Allow" }));
  const again = await screen.findByRole("button", { name: "Try again" });
  await offerFromOwner("2".repeat(16));
  expect(screen.getByRole("button", { name: "Try again" })).toBe(again);
  await user.click(again);
  (await screen.findByRole("button", { name: "Try again" })).focus();
  await user.keyboard("{Enter}");
  // Both went to the first offer; the second still waits for an answer.
  expect(await screen.findByText("Connected")).toBeTruthy();
  expect(pair).toHaveBeenCalledTimes(3);
  expect(personPairing.snapshot().current?.entry.offer.offer).toBe(
    "1".repeat(16),
  );
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.getByTestId("person-pairing-notice")).toBeTruthy();
  expect(personPairing.snapshot().later.map((e) => e.offer.offer)).toEqual([
    "2".repeat(16),
  ]);
});

it.each([
  ["Connected", "Done", undefined],
  ["Couldn't connect", "Close", "used"],
])(
  "a new offer waits behind %s, so %s can't allow it",
  async (title, close, error) => {
    const user = userEvent.setup();
    if (error) pair.mockRejectedValueOnce(new Error(error));
    render(<PersonPairingPrompt word="Mac" />);
    await offerFromOwner("1".repeat(16));
    await user.click(await screen.findByRole("button", { name: "Allow" }));
    await screen.findByText(title);
    await offerFromOwner("2".repeat(16));
    expect(screen.getByText(title)).toBeTruthy();
    await user.click(
      screen.getAllByRole("button", { name: close }).at(-1) as HTMLElement,
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByTestId("person-pairing-notice")).toBeTruthy();
    expect(pair).toHaveBeenCalledTimes(1);
  },
);

it("the notice goes away when its offer expires", async () => {
  vi.useFakeTimers({ now: NOW });
  try {
    render(<PersonPairingPrompt word="Mac" />);
    await offerFromOwner();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    act(() => vi.advanceTimersByTime(3_590_000));
    expect(screen.getByTestId("person-pairing-notice")).toBeTruthy();
    act(() => vi.advanceTimersByTime(11_000));
    expect(screen.queryByTestId("person-pairing-notice")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("offers Try again when the machine didn't answer", async () => {
  pair.mockRejectedValueOnce(new Error("timed out"));
  render(<PersonPairingPrompt word="Mac" />);
  await offerFromOwner();
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
  });
  expect(await screen.findByText("Couldn't connect")).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  });
  expect(await screen.findByText("Connected")).toBeTruthy();
  expect(pair).toHaveBeenCalledTimes(2);
});

it("offers only Close when the offer itself is no good", async () => {
  pair.mockRejectedValueOnce(new Error("used"));
  render(<PersonPairingPrompt word="Mac" />);
  await offerFromOwner();
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
  });
  expect(await screen.findByText(/already used this offer/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});
