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
import { modeLine, parseGatewayDevices, showDevices } from "./machine-devices";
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
    <MachineDevices machineId="m1" client={client} online section={Section} />,
  );
  expect(await screen.findByText(/Trial mode/)).toBeTruthy();
  expect(call).toHaveBeenCalledWith(
    "gateway.devices.list",
    {},
    expect.objectContaining({ machineId: "m1" }),
  );
  expect(screen.getByTestId("this-device").textContent).toBe(
    "This device: aa11-bb22-0000",
  );
  const pending = screen.getByTestId("pending-device");
  expect(pending.textContent).toContain("cc33-dd44-1111");
  expect(pending.textContent).toContain("3 attempts");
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
    <MachineDevices machineId="m1" client={client} online section={Section} />,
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
    <MachineDevices machineId="m1" client={client} online section={Section} />,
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
  await waitFor(() =>
    expect(screen.getByTestId("this-device").textContent).toBe(
      "This device: aa11-bb22-0000 · approved",
    ),
  );
});

it("shows nothing for a guest, an older host, a machine without a gateway, or offline", async () => {
  const failing = {
    call: vi.fn(async () => {
      throw new Error(
        'Method "gateway.devices.list" is not permitted for guest accounts',
      );
    }),
  } as MachineClient;
  const { container, rerender } = render(
    <MachineDevices machineId="m1" client={failing} online section={Section} />,
  );
  await act(async () => {});
  expect(container.textContent).toBe("");

  const none = fakeClient(
    listing({ gateway: { mode: "not-installed" }, devices: [], pending: [] }),
  );
  rerender(
    <MachineDevices
      machineId="m1"
      client={none.client}
      online
      section={Section}
    />,
  );
  await act(async () => {});
  expect(container.textContent).toBe("");

  const offline = fakeClient(listing());
  rerender(
    <MachineDevices
      machineId="m1"
      client={offline.client}
      online={false}
      section={Section}
    />,
  );
  await act(async () => {});
  expect(offline.call).not.toHaveBeenCalled();
  expect(container.textContent).toBe("");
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
    <MachineDevices machineId="m1" client={client} online section={Section} />,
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
        client={client}
        online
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
    expect(screen.getByTestId("devices-stale").textContent).toMatch(
      /Couldn't refresh/,
    );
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
