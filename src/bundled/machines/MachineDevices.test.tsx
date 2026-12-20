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
  modeLine,
  parseGatewayDevices,
  readFailure,
  showDevices,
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
  expect(modeLine("log")).toContain(
    "until you switch to approved devices only",
  );
});
const GATEWAY = `9a8b7c6d${"3".repeat(56)}`;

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
  expect(await screen.findByText("Trial: everyone still gets in")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Your devices" })).toBeTruthy();
  // The waiting phone knocked but isn't shown: only the journal has it.
  expect(screen.queryByText(/cc33-dd44-1111/)).toBeNull();
  expect(screen.queryByText(/Waiting for approval/)).toBeNull();
  const row = screen.getByTestId("approved-device");
  expect(row.textContent).toContain("Laptop");
  expect(row.textContent).toContain("ee55-ff66-2222");
  expect(row.textContent).toContain("used 2 minutes ago");

  fireEvent.click(screen.getByRole("button", { name: "Rename Laptop" }));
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
    "aa11-bb22-0000",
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
  const mine = screen
    .getAllByTestId("approved-device")
    .find((row) => row.textContent?.includes("aa11-bb22-0000"));
  expect(mine?.textContent).toContain("This device");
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
    /Can't reach this machine/,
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
    fireEvent.click(
      await screen.findByRole("button", { name: "Rename Laptop" }),
    );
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
    "No devices yet. Pair one with a QR code or a link.",
  );
  expect(screen.getByRole("button", { name: "Add a device" })).toBeTruthy();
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
    /Update buzz-host on this machine/,
  );
  expect(screen.queryByRole("button", { name: "Add a device" })).toBeNull();
});
