// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import { MachineDevices } from "./MachineDevices";
import {
  isDeviceType,
  modeLine,
  nameClashes,
  type PendingDevice,
  parseGatewayDevices,
  readFailure,
  showDevices,
  suggestedName,
  untrustedText,
} from "./machine-devices";
import type { MachineClient } from "./machine-services";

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
  expect(modeLine("enforce")).toMatch(/Only approved devices/);
});

it("lists waiting and approved devices, and approves one with a name", async () => {
  const { call, client } = fakeClient(listing());
  render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online
      supported
      section={Section}
    />,
  );
  expect(await screen.findByText("Trial: everyone still gets in")).toBeTruthy();
  expect(call).toHaveBeenCalledWith(
    "gateway.devices.list",
    {},
    expect.objectContaining({ machineId: "m1" }),
  );
  expect(screen.getByTestId("this-device").textContent).toContain(
    "aa11-bb22-0000",
  );
  const pending = screen.getByTestId("pending-device");
  expect(pending.textContent).toContain("cc33-dd44-1111");
  expect(pending.textContent).toContain("Unnamed device");
  expect(pending.textContent).toContain("seen 1 minute ago");
  expect(screen.getByTitle(/First seen .* · 3 attempts/)).toBeTruthy();
  expect(screen.getByTestId("approved-device").textContent).toContain("Laptop");

  fireEvent.click(
    screen.getByRole("button", { name: "Approve device cc33-dd44-1111" }),
  );
  fireEvent.change(screen.getByLabelText("Name for device cc33-dd44-1111"), {
    target: { value: "  Phone " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "gateway.devices.approve",
      { device: PHONE, label: "Phone" },
      { machineId: "m1" },
    ),
  );
  await waitFor(() =>
    expect(screen.queryByTestId("pending-device")).toBeNull(),
  );
  expect(screen.getAllByTestId("approved-device")).toHaveLength(2);
});

it("removes after a confirmation, and shows a host error", async () => {
  const { call, client } = fakeClient(listing({ pending: [] }));
  render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online
      supported
      section={Section}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Remove Laptop" }));
  expect(
    screen.getByText(/Remove Laptop\? It can't use the private link/),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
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

  call.mockImplementationOnce(async () => {
    throw new Error("A device name can't contain #");
  });
  fireEvent.click(screen.getByRole("button", { name: "Approve this device…" }));
  fireEvent.change(screen.getByLabelText("Name for this device"), {
    target: { value: "a#b" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "A device name can't contain #",
  );
});

it("marks this device and offers to approve it before it connects", async () => {
  const { call, client } = fakeClient(
    listing({ mode: undefined, gateway: { mode: "off" }, pending: [] }),
  );
  render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online
      supported
      section={Section}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Approve this device…" }),
  );
  expect(
    (screen.getByLabelText("Name for this device") as HTMLInputElement).value,
  ).toBe("This device");
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "gateway.devices.approve",
      { device: THIS, label: "This device" },
      { machineId: "m1" },
    ),
  );
  // Approved: marked in the list, and the line says so with no button.
  await waitFor(() =>
    expect(screen.getByTestId("this-device").textContent).toContain(
      "· approved",
    ),
  );
  expect(
    screen.queryByRole("button", { name: "Approve this device…" }),
  ).toBeNull();
  const mine = screen
    .getAllByTestId("approved-device")
    .find((row) => row.textContent?.includes("aa11-bb22-0000"));
  expect(mine?.textContent).toContain("This device");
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

it("shows why the first read failed, with a retry, instead of hiding", async () => {
  let fail = true;
  const call = vi.fn(async () => {
    if (fail)
      throw new Error(
        'Method "gateway.devices.list" is only for this machine\'s owner',
      );
    return listing();
  });
  render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={{ call } as MachineClient}
      online
      supported
      section={Section}
    />,
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Couldn't load the devices. Method \"gateway.devices.list\" is only for this machine's owner",
  );
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByTestId("pending-device")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps the list when the machine goes offline, without actions", async () => {
  const { call, client } = fakeClient(listing());
  const { rerender } = render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online
      supported
      section={Section}
    />,
  );
  await screen.findByTestId("pending-device");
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
  expect(screen.getByTestId("devices-stale").textContent).toMatch(
    /Can't reach this machine/,
  );
  expect(screen.getByTestId("pending-device")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  const calls = call.mock.calls.length;
  await act(async () => {});
  expect(call.mock.calls.length).toBe(calls);
});

it("leads with what a waiting device says it is, marks this device, and suggests it as the name", async () => {
  const { call, client } = fakeClient(
    listing({
      pending: [
        {
          nodeId: THIS,
          firstSeen: NOW - 600,
          lastSeen: NOW - 30,
          refused: 0,
          description: "Work laptop \u2014 macOS",
          app: "1.0.18",
        },
        {
          nodeId: PHONE,
          firstSeen: NOW - 600,
          lastSeen: NOW - 60,
          refused: 3,
          description: "Desk#1\u202e\nPC",
        },
      ],
    }),
  );
  render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online
      supported
      section={Section}
    />,
  );
  const [mine, other] = await screen.findAllByTestId("pending-device");
  expect(mine?.textContent).toContain("Work laptop \u2014 macOS");
  expect(mine?.textContent).toContain("This device");
  expect(mine?.textContent).toContain("aa11-bb22-0000");
  expect(mine?.textContent).toContain("app 1.0.18");
  expect(mine?.textContent).not.toContain("attempt");
  // Already listed: the line says it's waiting, with no second button.
  const line = screen.getByTestId("this-device");
  expect(line.textContent).toContain("This device: aa11-bb22-0000");
  expect(line.textContent).toContain("waiting for approval");
  expect(line.textContent).toContain("type and system");
  expect(
    screen.queryByRole("button", { name: "Approve this device…" }),
  ).toBeNull();
  expect(other?.textContent).toContain("Desk#1 PC");
  expect(other?.textContent).not.toContain("This device");
  fireEvent.click(
    screen.getByRole("button", { name: "Approve Desk#1 PC (cc33-dd44-1111)" }),
  );
  const field = screen.getByLabelText(
    "Name for device cc33-dd44-1111",
  ) as HTMLInputElement;
  expect(field.value).toBe("Desk 1 PC");
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "gateway.devices.approve",
      { device: PHONE, label: "Desk 1 PC" },
      { machineId: "m1" },
    ),
  );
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
  expect(
    suggestedName({
      nodeId: PHONE,
      code: "",
      firstSeen: 0,
      lastSeen: 0,
      refused: 0,
      description: "y".repeat(64),
    }),
  ).toHaveLength(60);
});

it("shows the full id on hover and copy, and warns when two waiting devices share a code", async () => {
  const twin = `cc33dd441111${"9".repeat(52)}`;
  const { client } = fakeClient(
    listing({
      pending: [
        { nodeId: PHONE, firstSeen: NOW - 600, lastSeen: NOW - 60, refused: 3 },
        { nodeId: twin, firstSeen: NOW - 500, lastSeen: NOW - 50, refused: 1 },
      ],
    }),
  );
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online
      supported
      section={Section}
    />,
  );
  const rows = await screen.findAllByTestId("pending-device");
  expect(rows).toHaveLength(2);
  expect(screen.getAllByTestId("shared-code")).toHaveLength(2);
  expect(screen.getAllByTestId("shared-code")[0]?.textContent).toContain(PHONE);
  expect(screen.getAllByTitle(PHONE)[0]?.textContent).toBe("cc33-dd44-1111");
  expect(screen.getByTitle(THIS).textContent).toBe("aa11-bb22-0000");
  fireEvent.click(
    screen.getAllByRole("button", {
      name: "Copy the full id of device cc33-dd44-1111",
    })[0] as HTMLElement,
  );
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(PHONE));
});

it("keeps the last list and an open form when a refresh fails", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { call, client } = fakeClient(listing());
    render(
      <MachineDevices
        machineId="m1"
        machineName="Test box"
        client={client}
        online
        supported
        section={Section}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Approve device cc33-dd44-1111",
      }),
    );
    fireEvent.change(screen.getByLabelText("Name for device cc33-dd44-1111"), {
      target: { value: "Phone" },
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
      (
        screen.getByLabelText(
          "Name for device cc33-dd44-1111",
        ) as HTMLInputElement
      ).value,
    ).toBe("Phone");
    expect(screen.getByTestId("approved-device").textContent).toContain(
      "Laptop",
    );
    // The next good read clears the note.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.queryByTestId("devices-stale")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("drops a description that claims to be this device, and flags copied names", async () => {
  const TWIN = `aa00bb00${"3".repeat(56)}`;
  const { client } = fakeClient(
    listing({
      pending: [
        // Claims to be this device (any case, compatibility forms).
        {
          nodeId: PHONE,
          firstSeen: 1,
          lastSeen: NOW,
          refused: 1,
          description: "\uff34his  DEVICE \u2014 macOS",
        },
        // Copies the approved "Laptop".
        {
          nodeId: TWIN,
          firstSeen: 1,
          lastSeen: NOW,
          refused: 1,
          description: " laptop ",
        },
        // Two waiting devices with the same name.
        {
          nodeId: `0101${"4".repeat(60)}`,
          firstSeen: 1,
          lastSeen: NOW,
          refused: 1,
          description: "Desk PC",
        },
        {
          nodeId: `0202${"5".repeat(60)}`,
          firstSeen: 1,
          lastSeen: NOW,
          refused: 1,
          description: "desk pc",
        },
      ],
    }),
  );
  render(
    <MachineDevices
      machineId="m1"
      machineName="Test box"
      client={client}
      online
      supported
      section={Section}
    />,
  );
  const rows = await screen.findAllByTestId("pending-device");
  expect(rows[0]?.textContent).toContain("Unnamed device");
  expect(rows[0]?.textContent).not.toMatch(/this device/i);
  const clashes = screen.getAllByTestId("name-clash");
  expect(clashes).toHaveLength(3);
  expect(rows[1]?.textContent).toMatch(
    /An approved device already has this name/,
  );
  expect(rows[2]?.textContent).toMatch(
    /Another waiting device uses the same name/,
  );
  // A copied name isn't suggested.
  fireEvent.click(screen.getByRole("button", { name: /^Approve laptop/ }));
  expect(
    (screen.getByLabelText(/^Name for device aa00/) as HTMLInputElement).value,
  ).toBe("");
  // The real "This device" line is still there, from this app's own key.
  expect(screen.getByTestId("this-device").textContent).toContain(
    "This device: aa11-bb22-0000",
  );
  expect(nameClashes({ mode: "log", devices: [], pending: [] }).size).toBe(0);
});

it("neither flags nor suggests a bare device type", () => {
  const waiting = (nodeId: string, description: string): PendingDevice => ({
    nodeId,
    code: "",
    firstSeen: 0,
    lastSeen: 0,
    refused: 0,
    description,
  });
  expect(isDeviceType("Mac (Apple silicon) — macOS")).toBe(true);
  expect(isDeviceType("linux pc")).toBe(true);
  expect(isDeviceType("Computer")).toBe(true);
  expect(isDeviceType("Mac (Intel) laptop")).toBe(false);
  expect(isDeviceType("Kitchen Mac")).toBe(false);
  const pending = [
    waiting(PHONE, "Mac (Apple silicon) — macOS"),
    waiting(LAPTOP, "Mac (Apple silicon) — macOS"),
  ];
  expect(
    nameClashes({
      mode: "log",
      devices: [
        {
          nodeId: `ee55${"0".repeat(60)}`,
          code: "",
          label: "Mac (Apple silicon) — macOS",
          added: null,
          lastSeen: null,
        },
      ],
      pending,
    }).size,
  ).toBe(0);
  expect(suggestedName(pending[0] as PendingDevice)).toBe("");
  expect(suggestedName(waiting(PHONE, "Kitchen Mac"))).toBe("Kitchen Mac");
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
  expect(modeLine("log")).toContain(
    "until you switch to approved devices only",
  );
});
