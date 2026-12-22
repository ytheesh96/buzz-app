// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);
// Profiles by pubkey, as the community's profile cache would give them.
const profiles = vi.hoisted(() => new Map<string, { name: string }>());
vi.mock("../agents/AgentShareAccess", () => ({
  useProfiles: () => profiles,
}));

import { MachineDevices } from "./MachineDevices";
import {
  accessSentence,
  devicesByPerson,
  parseGatewayDevices,
  readFailure,
  showDevices,
  untrustedText,
} from "./machine-devices";
import { type MachineClient, provideMachineService } from "./machine-services";

const THIS = `aa11bb22${"0".repeat(56)}`;
const PHONE = `cc33dd44${"1".repeat(56)}`;
const LAPTOP = `ee55ff66${"2".repeat(56)}`;
const NOW = Math.floor(Date.now() / 1000);

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function listing(overrides: Record<string, unknown> = {}) {
  return {
    gateway: { mode: "log", nodeId: null, allowFile: "/x/allow" },
    devices: [
      {
        nodeId: LAPTOP,
        code: LAPTOP.slice(0, 8),
        label: "Laptop",
        added: "2026-12-17",
        lastSeen: NOW - 120,
      },
    ],
    pending: [
      {
        nodeId: PHONE,
        code: PHONE.slice(0, 8),
        firstSeen: NOW - 600,
        lastSeen: NOW - 60,
        refused: 3,
      },
    ],
    ...overrides,
  };
}

function fakeClient(initial: unknown) {
  let current = initial;
  const call = vi.fn(
    async (method: string, params?: Record<string, unknown>) => {
      if (method === "gateway.devices.list") return current;
      if (method === "gateway.devices.approve") {
        const l = current as ReturnType<typeof listing>;
        current = {
          ...l,
          pending: l.pending.filter((p) => p.nodeId !== params?.device),
          devices: [
            ...l.devices,
            {
              nodeId: params?.device,
              code: String(params?.device).slice(0, 8),
              label: params?.label,
              added: "2026-12-18",
              lastSeen: null,
            },
          ],
        };
        return {};
      }
      if (method === "gateway.devices.remove") {
        const l = current as ReturnType<typeof listing>;
        current = {
          ...l,
          devices: l.devices.filter((d) => d.nodeId !== params?.device),
        };
        return {};
      }
      if (method === "gateway.devices.rename") return {};
      throw new Error(`Unknown method ${method}`);
    },
  );
  return { call, client: { call } as MachineClient };
}

beforeEach(() => {
  tauri.isTauri.mockReturnValue(true);
  tauri.invoke.mockReset();
  tauri.invoke.mockImplementation(async (command: string) =>
    command === "relay_iroh_device_id" ? THIS : undefined,
  );
});

afterEach(() => cleanup());

it("parses the host's list and drops malformed entries", () => {
  const parsed = parseGatewayDevices(
    listing({
      pending: [
        { nodeId: "nope" },
        { nodeId: PHONE, firstSeen: -1, lastSeen: "x", refused: 2.7 },
      ],
    }),
  );
  expect(parsed?.mode).toBe("log");
  expect(parsed?.pending).toEqual([
    {
      nodeId: PHONE,
      code: "cc33-dd44-1111",
      firstSeen: 0,
      lastSeen: 0,
      refused: 2,
    },
  ]);
  expect(parsed?.devices[0]?.label).toBe("Laptop");
  expect(parseGatewayDevices({ gateway: { mode: "weird" } })).toBeUndefined();
  expect(parseGatewayDevices(undefined)).toBeUndefined();
  expect(showDevices({ mode: "not-installed", devices: [], pending: [] })).toBe(
    false,
  );
  expect(showDevices({ mode: "off", devices: [], pending: [] })).toBe(true);
  expect(accessSentence("enforce")).toBe("Only the devices below can connect.");
});

it("shows nothing for an older host, a machine without a gateway, or offline before a list", async () => {
  const older = fakeClient(listing());
  const { container, rerender } = render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={older.client}
      online
      supported={false}
      section={Section}
    />,
  );
  await act(async () => {});
  expect(older.call).not.toHaveBeenCalled();
  expect(container.textContent).toBe("");

  const none = fakeClient(
    listing({ gateway: { mode: "not-installed" }, devices: [], pending: [] }),
  );
  rerender(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={none.client}
      online
      supported
      section={Section}
    />,
  );
  await act(async () => {});
  expect(container.textContent).toBe("");

  const offline = fakeClient(listing());
  rerender(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={offline.client}
      online={false}
      supported
      section={Section}
    />,
  );
  await act(async () => {});
  expect(offline.call).not.toHaveBeenCalled();
  expect(container.textContent).toBe("");
});

it("cleans what devices say and keeps it display-only", () => {
  expect(untrustedText(" a\u0000b\u200f\u2028c  d ", 64)).toBe("a b c d");
  expect(untrustedText(42, 64)).toBe("");
  expect(untrustedText("\u{1F600}".repeat(80), 64)).toBe(
    "\u{1F600}".repeat(64),
  );
  const parsed = parseGatewayDevices(
    listing({
      pending: [
        {
          nodeId: PHONE,
          firstSeen: 1,
          lastSeen: 2,
          refused: 1,
          description: " ",
          app: "9",
        },
        {
          nodeId: LAPTOP,
          firstSeen: 1,
          lastSeen: 2,
          refused: 1,
          description: "x".repeat(99),
          app: "1".repeat(99),
        },
      ],
    }),
  );
  expect(parsed?.pending[0]).not.toHaveProperty("description");
  expect(parsed?.pending[0]).not.toHaveProperty("app");
  expect(parsed?.pending[1]?.description).toHaveLength(64);
  expect(parsed?.pending[1]?.app).toHaveLength(32);
});

it("says a timeout or a lost connection in plain words", () => {
  expect(
    readFailure('Method "gateway.devices.list" timed out', "Test box"),
  ).toBe("Test box didn't answer.");
  expect(readFailure("Host request timed out", "Test box")).toBe(
    "Test box didn't answer.",
  );
  expect(readFailure("WebSocket closed", "Test box")).toBe(
    "Lost the connection to Test box.",
  );
  expect(readFailure("A device name can't contain #", "Test box")).toBe(
    "A device name can't contain #",
  );
});

it("cuts runs of combining marks and keeps the wording plain", () => {
  expect(untrustedText(`a${"\u0301".repeat(60)}b`, 64)).toBe("a\u0301\u0301b");
  expect(accessSentence("log")).toBe(
    "Everyone in your community can connect for now.",
  );
});
const GATEWAY = `9a8b7c6d${"3".repeat(56)}`;

/** Open a device's ⋯ menu and pick `item`. */
async function openMenu(device: string, item: string) {
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: `Actions for ${device}` }),
  );
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

function render0(
  client: MachineClient,
  props: Partial<Parameters<typeof MachineDevices>[0]> = {},
) {
  return render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online
      supported
      section={Section}
      {...props}
    />,
  );
}

it("lists your devices only: no waiting list, rename and remove in reach", async () => {
  const { call, client } = fakeClient(listing());
  render0(client);
  expect(
    await screen.findByText("Everyone in your community can connect for now."),
  ).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Your devices" })).toBeTruthy();
  // The waiting phone knocked but isn't shown: only the journal has it.
  expect(screen.queryByText(/cc33-dd44-1111/)).toBeNull();
  expect(screen.queryByText(/Waiting for approval/)).toBeNull();
  const row = screen.getByTestId("approved-device");
  expect(row.textContent).toContain("Laptop");
  expect(row.textContent).toContain("Used 2 minutes ago");
  // The code stays out of the way until Show code.
  expect(row.textContent).not.toContain("ee55-ff66-2222");

  await openMenu("Laptop", "Rename");
  fireEvent.change(screen.getByLabelText("New name for Laptop"), {
    target: { value: " Work laptop " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Rename" }));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "gateway.devices.rename",
      { device: LAPTOP, label: "Work laptop" },
      { machineId: "m1" },
    ),
  );
});

it("removes after a confirmation, and shows a host error", async () => {
  const { call, client } = fakeClient(listing({ pending: [] }));
  render0(client);
  await screen.findByTestId("approved-device");
  await openMenu("Laptop", "Remove");
  const dialog = await screen.findByRole("alertdialog", {
    name: "Remove Laptop?",
  });
  expect(call).not.toHaveBeenCalledWith(
    "gateway.devices.remove",
    expect.anything(),
    expect.anything(),
  );
  // A refusal is shown in the dialog, which stays open to try again.
  call.mockImplementationOnce(async () => {
    throw new Error("The allow list is locked");
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe(
    "The allow list is locked",
  );
  expect(screen.getByTestId("approved-device")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "gateway.devices.remove",
      { device: LAPTOP },
      { machineId: "m1" },
    ),
  );
  await waitFor(() =>
    expect(screen.queryByTestId("approved-device")).toBeNull(),
  );
  expect(screen.getByTestId("devices-empty").textContent).toContain(
    "No devices yet",
  );

  call.mockImplementationOnce(async () => {
    throw new Error("A device name can't contain #");
  });
  fireEvent.click(screen.getByRole("button", { name: "Add this device…" }));
  fireEvent.change(screen.getByLabelText("Name for this device"), {
    target: { value: "a#b" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "A device name can't contain #",
  );
});

it("offers to add this device, then marks it in the list", async () => {
  const { call, client } = fakeClient(
    listing({ gateway: { mode: "off" }, pending: [] }),
  );
  render0(client);
  expect((await screen.findByTestId("this-device")).textContent).toContain(
    "Not added yet",
  );
  fireEvent.click(screen.getByRole("button", { name: "Add this device…" }));
  expect(
    (screen.getByLabelText("Name for this device") as HTMLInputElement).value,
  ).toBe("This device");
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "gateway.devices.approve",
      { device: THIS, label: "This device" },
      { machineId: "m1" },
    ),
  );
  await waitFor(() => expect(screen.queryByTestId("this-device")).toBeNull());
  // Its name and the "This device" tag (from this app's own key).
  const mine = screen
    .getAllByTestId("approved-device")
    .find((row) => row.textContent?.includes("This device"));
  expect(mine?.textContent).toMatch(/^This deviceThis device/);
});

it("shows why the first read failed, with a retry, instead of hiding", async () => {
  let fail = true;
  const call = vi.fn(async () => {
    if (fail)
      throw new Error(
        'Method "gateway.devices.list" is only for this machine\'s owner',
      );
    return listing();
  });
  render0({ call } as MachineClient);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Couldn't load the devices. Method \"gateway.devices.list\" is only for this machine's owner",
  );
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByTestId("approved-device")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps the list when the machine goes offline, without actions", async () => {
  const { call, client } = fakeClient(listing());
  const { rerender } = render0(client, { pairing: true });
  await screen.findByTestId("approved-device");
  rerender(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online={false}
      supported
      pairing
      section={Section}
    />,
  );
  expect(screen.getByTestId("devices-stale").textContent).toMatch(
    /Showing the last list/,
  );
  expect(screen.getByTestId("approved-device")).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: /Rename|Remove|Add/ }),
  ).toBeNull();
  const calls = call.mock.calls.length;
  await act(async () => {});
  expect(call.mock.calls.length).toBe(calls);
});

it("keeps the last list and an open form when a refresh fails", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { call, client } = fakeClient(listing());
    render0(client);
    await screen.findByTestId("approved-device");
    await openMenu("Laptop", "Rename");
    fireEvent.change(screen.getByLabelText("New name for Laptop"), {
      target: { value: "Desk" },
    });
    call.mockImplementationOnce(async () => {
      throw new Error("connection lost");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    const stale = screen.getByTestId("devices-stale");
    expect(stale.textContent).toBe(
      "Couldn't refresh: Lost the connection to Test box. Showing the last list.",
    );
    expect(stale.getAttribute("title")).toBe("connection lost");
    expect(
      (screen.getByLabelText("New name for Laptop") as HTMLInputElement).value,
    ).toBe("Desk");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.queryByTestId("devices-stale")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("says how to pair when the list is empty, or to update an older host", async () => {
  const empty = listing({
    gateway: { mode: "enforce", nodeId: GATEWAY },
    devices: [],
    pending: [],
  });
  const { rerender } = render0(fakeClient(empty).client, { pairing: true });
  expect((await screen.findByTestId("devices-empty")).textContent).toBe(
    "No devices yet. Devices show up here when people open your invites.",
  );
  // No empty card for your own devices: just the line and Add device.
  expect(screen.queryByTestId("device-group")).toBeNull();
  expect(screen.getByRole("button", { name: "Add device…" })).toBeTruthy();
  rerender(
    <MachineDevices
      machineId="m2"
      machineName="Old box"
      client={fakeClient(empty).client}
      online
      supported
      section={Section}
    />,
  );
  expect((await screen.findByTestId("devices-empty")).textContent).toMatch(
    /Update this machine/,
  );
  expect(screen.queryByRole("button", { name: "Add device…" })).toBeNull();
});

const ANU = "ab".repeat(32);
const ROBIN = "cd".repeat(32);
const ANU_PHONE = `bb77cc88${"4".repeat(56)}`;
const ROBIN_PC = `dd99ee00${"5".repeat(56)}`;
const OFFER = "0123456789abcdef";

const device = (nodeId: string, label: string, person?: string) => ({
  nodeId,
  code: nodeId.slice(0, 8),
  label,
  added: "2026-12-18",
  lastSeen: null,
  ...(person ? { memberPubkey: person } : {}),
});

/** A host that lists devices and the offers sent to people. */
function peopleClient(devices: unknown[], pairings: unknown[], mode = "log") {
  let offers = pairings;
  const call = vi.fn(
    async (method: string, params?: Record<string, unknown>) => {
      if (method === "gateway.devices.list")
        return { gateway: { mode, nodeId: GATEWAY }, devices, pending: [] };
      if (method === "gateway.pair.list") return { pairings: offers };
      if (method === "gateway.pair.cancel") {
        offers = offers.filter(
          (o) => (o as { offer: string }).offer !== params?.offer,
        );
        return {};
      }
      throw new Error(`Unknown method ${method}`);
    },
  );
  return { call, client: { call } as MachineClient };
}

it("parses whose device it is (a pubkey only) and groups the owner's first", () => {
  const parsed = parseGatewayDevices(
    listing({
      devices: [
        device(ROBIN_PC, "Robin's PC", ROBIN),
        device(LAPTOP, "Laptop"),
        { ...device(PHONE, "Phone"), memberPubkey: "Anu" },
        device(ANU_PHONE, "Anu's phone", ANU),
      ],
    }),
  );
  expect(parsed?.devices.map((d) => d.memberPubkey)).toEqual([
    ROBIN,
    undefined,
    undefined,
    ANU,
  ]);
  const groups = devicesByPerson(parsed?.devices ?? []);
  expect(groups.map((g) => [g.person, g.devices.map((d) => d.label)])).toEqual([
    ["", ["Laptop", "Phone"]],
    [ROBIN, ["Robin's PC"]],
    [ANU, ["Anu's phone"]],
  ]);
  // Always a "You" group, even with no devices of the owner's.
  expect(devicesByPerson([])).toEqual([{ person: "", devices: [] }]);
});

it("groups devices by person, names them from profiles, and puts a waiting offer in its person's card", async () => {
  profiles.set(ANU, { name: "Anu" });
  const session = {};
  const snapshot = {
    viewer: "ee".repeat(32),
    memberships: [{ id: "wss://relay.example.com", name: "Home" }],
  };
  const reader = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    retained: () => ({ status: "ready", viewer: "ee".repeat(32), session }),
  };
  const clear = provideMachineService("communities", reader as never);
  try {
    const { client } = peopleClient(
      [
        device(LAPTOP, "Laptop"),
        device(ANU_PHONE, "Anu's phone", ANU),
        device(ROBIN_PC, "Robin's PC", ROBIN),
      ],
      [
        // Already in the list: not shown again as an offer.
        {
          offer: "1111111111111111",
          person: ANU,
          personName: "Anu",
          state: "confirmed",
          expiresAt: NOW + 60,
        },
        {
          offer: OFFER,
          person: ANU,
          personName: "Anu (old)",
          state: "waiting",
          expiresAt: NOW + 3600,
        },
      ],
    );
    render0(client, { pairing: true, personPairing: true });
    const anu = await screen.findByRole("list", { name: "Anu's devices" });
    await waitFor(() =>
      expect(anu.textContent).toContain("Hasn't accepted yet"),
    );
    expect(anu.textContent).toContain("Anu's phone");
    const groups = screen.getAllByTestId("device-group");
    // Your own first, then each person; Robin has no profile name here.
    expect(groups.map((g) => g.firstChild?.textContent)).toEqual([
      "Your own",
      "Anu",
      expect.stringMatching(/^npub1|^cdcdcdcd/),
    ]);
    expect(
      screen.getByRole("list", { name: "Your devices" }).textContent,
    ).toContain("Laptop");
  } finally {
    clear();
    profiles.clear();
  }
});

it("a waiting offer to a new person gets its own card, and Cancel withdraws it", async () => {
  const { call, client } = peopleClient(
    [device(LAPTOP, "Laptop")],
    [
      {
        offer: OFFER,
        person: ROBIN,
        personName: "Robin",
        state: "waiting",
        expiresAt: NOW + 3600,
      },
    ],
  );
  render0(client, { pairing: true, personPairing: true });
  const robin = await screen.findByRole("list", { name: "Robin's devices" });
  expect(robin.textContent).toContain("Hasn't accepted yet");
  fireEvent.click(
    screen.getByRole("button", { name: "Cancel the offer to Robin" }),
  );
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "gateway.pair.cancel",
      { offer: OFFER },
      { machineId: "m1" },
    ),
  );
  await waitFor(() =>
    expect(screen.queryByRole("list", { name: "Robin's devices" })).toBeNull(),
  );
});

it("says which of several unnamed devices it removes", async () => {
  const unnamed = (nodeId: string) => ({
    nodeId,
    label: "",
    added: "2026-12-18",
    lastSeen: null,
  });
  const { client } = fakeClient(
    listing({ pending: [], devices: [unnamed(LAPTOP), unnamed(PHONE)] }),
  );
  render0(client);
  const [first] = await screen.findAllByTestId("approved-device");
  fireEvent.click(
    within(first as HTMLElement).getByRole("button", {
      name: "Actions for Unnamed device (ee55-ff66-2222)",
    }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  expect(
    await screen.findByRole("alertdialog", {
      name: "Remove Unnamed device (ee55-ff66-2222)?",
    }),
  ).toBeTruthy();
});

it("the ⋯ menu shows and hides the code, renames, and asks before removing", async () => {
  const { call, client } = fakeClient(listing({ pending: [] }));
  render0(client);
  const row = await screen.findByTestId("approved-device");
  expect(row.textContent).not.toContain("ee55-ff66-2222");
  await openMenu("Laptop", "Show code");
  expect(row.textContent).toContain("Code ee55-ff66-2222");
  expect(screen.getByRole("button", { name: /Copy/ })).toBeTruthy();
  await openMenu("Laptop", "Hide code");
  expect(row.textContent).not.toContain("ee55-ff66-2222");

  await openMenu("Laptop", "Rename");
  expect(screen.getByLabelText("New name for Laptop")).toBeTruthy();
  // The menu steps aside while the form is open.
  expect(
    screen.queryByRole("button", { name: "Actions for Laptop" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  // Remove asks in a dialog; Cancel leaves the device alone.
  await openMenu("Laptop", "Remove");
  await screen.findByRole("alertdialog", { name: "Remove Laptop?" });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(call).not.toHaveBeenCalledWith(
    "gateway.devices.remove",
    expect.anything(),
    expect.anything(),
  );
});

it("offline, the menu only shows the code", async () => {
  const { client } = fakeClient(listing({ pending: [] }));
  const { rerender } = render0(client);
  await screen.findByTestId("approved-device");
  rerender(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online={false}
      supported
      section={Section}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Actions for Laptop" }));
  expect(
    (await screen.findAllByRole("menuitem")).map((i) => i.textContent),
  ).toEqual(["Show code"]);
});

it("says who can connect in one sentence; Add device and Send to a person sit at the end", async () => {
  const { client } = peopleClient([device(LAPTOP, "Laptop")], [], "enforce");
  render0(client, { pairing: true, personPairing: true });
  expect((await screen.findByTestId("devices-mode")).textContent).toBe(
    "Only the devices below can connect.",
  );
  expect(screen.getByRole("button", { name: "Add device…" })).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Send to a person…" }),
  ).toBeTruthy();
  // No Access label/value row any more.
  expect(screen.queryByText("Access")).toBeNull();
});
