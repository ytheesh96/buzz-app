// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
}));

import {
  admitPersonPairing,
  personPairingMessage,
  resetPersonPairing,
} from "./person-pairing";
import { PersonPairingPrompt } from "./PersonPairingPrompt";

const OWNER = "a".repeat(64);
const MEMBER = "b".repeat(64);
const NOW = Date.now();

const pair = vi.fn(async (_endpointAddr: string, _secret: string) => {});

beforeEach(() => {
  pair.mockClear();
  resetPersonPairing({
    open: async () => ({
      t: "buzz-person-pair/1",
      community: "https://relay.example",
      offer: "0123456789abcdef",
      secret: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
      endpointAddr: "eyJpZCI6ImFiYyJ9",
      expiresAt: Math.floor(NOW / 1000) + 3600,
      recipient: MEMBER,
    }),
    pair,
    saveRoute: async () => "saved",
    now: () => NOW,
    storage: undefined,
  });
});
afterEach(() => {
  cleanup();
  resetPersonPairing();
});

async function offerFromOwner() {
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
