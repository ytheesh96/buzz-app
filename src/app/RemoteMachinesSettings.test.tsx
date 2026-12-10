// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRef } from "react";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn<() => boolean>(() => false),
  invoke:
    vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: tauri.isTauri,
  invoke: tauri.invoke,
  Channel: class {
    onmessage: ((event: unknown) => void) | undefined;
  },
}));

// The dialog's "Host on this computer" section reads one shared controller;
// each test picks it (by default, outside the desktop app: no section).
const localHost = vi.hoisted(() => ({
  controller: undefined as
    | import("../features/agents/local-buzz-host").LocalBuzzHostController
    | undefined,
}));

vi.mock("../features/agents/local-buzz-host", async (importActual) => {
  const actual =
    await importActual<typeof import("../features/agents/local-buzz-host")>();
  return {
    ...actual,
    localBuzzHost: () =>
      (localHost.controller ??= actual.createLocalBuzzHostController({
        isTauri: () => false,
      })),
  };
});

import { MachineEditorDialog } from "./RemoteMachinesSettings";
import { ProviderDialog } from "../bundled/agents/ProviderDialog";
import { selfHostedProvider } from "../bundled/self-hosted-provider";
import type { RegisteredAgentType } from "../features/agents/service";
import { CloudIcon } from "../shared/design-system/icons";
import { createLocalBuzzHostController } from "../features/agents/local-buzz-host";
import { createRemoteMachineDiscovery } from "../features/agents/remote-machine-discovery";
import {
  offerMachinePairing,
  parseMachinePairingLink,
  peekMachinePairing,
} from "../features/agents/machine-pairing";
import {
  addRemoteMachine,
  remoteMachinesSnapshot,
  resetRemoteMachinesCache,
  SELF_HOSTED_TYPE_KEY,
} from "../features/agents/remote-machines";

class StubWebSocket {
  static mode: "ok" | "fail" = "ok";
  static helloExtra: Record<string, unknown> = {};
  static attestMode: "ok" | "unsupported" = "ok";
  static calls: Array<{ method: string; params?: Record<string, unknown> }> =
    [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;

  constructor(_url: string) {
    queueMicrotask(() => {
      if (!this.closed) this.onopen?.();
    });
  }

  send(raw: string) {
    const msg = JSON.parse(raw) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
    };
    StubWebSocket.calls.push({
      method: msg.method,
      ...(msg.params ? { params: msg.params } : {}),
    });
    if (StubWebSocket.mode === "fail") {
      this.onmessage?.({
        data: JSON.stringify({ id: msg.id, error: "connection refused" }),
      });
      return;
    }
    if (msg.method === "auth") {
      this.onmessage?.({
        data: JSON.stringify({ id: msg.id, result: { role: "admin" } }),
      });
    } else if (msg.method === "hello") {
      this.onmessage?.({
        data: JSON.stringify({
          id: msg.id,
          result: {
            host: "mac-mini.local",
            platform: "darwin",
            role: "admin",
            capabilities: { desktop: false },
            ...StubWebSocket.helloExtra,
          },
        }),
      });
    } else if (msg.method === "list") {
      this.onmessage?.({
        data: JSON.stringify({
          id: msg.id,
          result: { agents: [{ pubkey: "abc123", name: "MacBot" }] },
        }),
      });
    } else if (msg.method === "machine.attest") {
      this.onmessage?.({
        data: JSON.stringify(
          StubWebSocket.attestMode === "unsupported"
            ? { id: msg.id, error: "Unknown method: machine.attest" }
            : { id: msg.id, result: { attested: true } },
        ),
      });
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

let discoveryController:
  | ReturnType<typeof createRemoteMachineDiscovery>
  | undefined;

beforeEach(() => {
  discoveryController?.stop();
  discoveryController = undefined;
  localStorage.clear();
  resetRemoteMachinesCache();
  StubWebSocket.mode = "ok";
  StubWebSocket.helloExtra = {};
  StubWebSocket.attestMode = "ok";
  StubWebSocket.calls = [];
  vi.stubGlobal("WebSocket", StubWebSocket);
  tauri.isTauri.mockReturnValue(false);
  tauri.invoke.mockReset();
  localHost.controller = undefined;
});

afterEach(() => {
  discoveryController?.stop();
  discoveryController = undefined;
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetRemoteMachinesCache();
});

function connectDiscoveryRelay() {
  const session = { read: vi.fn().mockResolvedValue([]) };
  discoveryController = createRemoteMachineDiscovery({
    relay: {
      snapshot: () => ({
        status: "ready",
        origin: "https://relay.example.org",
        viewer: "11".repeat(32),
        cached: false,
        session,
      }),
      subscribe: () => () => {},
    } as never,
    isTauri: () => true,
    decryptStatuses: vi.fn().mockResolvedValue([]),
  });
}

const selfHosted = {
  key: SELF_HOSTED_TYPE_KEY,
  pluginId: "local.buzz-host",
  revision: "bundled",
  id: "omarchy",
  title: "Self-hosted",
  icon: CloudIcon,
  defaults: () => ({ config: {} }),
  provider: selfHostedProvider,
} satisfies RegisteredAgentType;

function renderManager() {
  return render(
    <ProviderDialog
      type={selfHosted}
      finalFocus={createRef<HTMLElement>()}
      onClose={() => {}}
    />,
  );
}

it("adds a machine from a 1-paste pairing link, shows platform/online status, and removes it inside one dialog", async () => {
  const user = userEvent.setup();
  renderManager();

  expect(screen.getByRole("dialog", { name: "Self-hosted" })).toBeVisible();
  expect(await screen.findByText("No remote machines connected")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Add machine" }));

  // Add replaces the list in place rather than stacking a second modal.
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  const urlInput = screen.getByLabelText("Pairing link or server address");
  expect(urlInput).toHaveFocus();
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  expect(urlInput).toHaveValue("wss://mac-mini.example.org/_buzz-host");
  expect(screen.getByLabelText(/Machine name/)).toHaveAttribute(
    "placeholder",
    "Mac Mini",
  );
  expect(screen.getByText("Access token detected")).toBeVisible();
  expect(screen.queryByLabelText(/Access token/)).toBeNull();

  await user.click(screen.getByRole("button", { name: "Connect and save" }));

  expect(await screen.findByText("Mac Mini")).toBeVisible();
  expect(screen.getByRole("dialog", { name: "Self-hosted" })).toBeVisible();
  expect(screen.queryByLabelText("Pairing link or server address")).toBeNull();
  expect(screen.getByText("macOS")).toBeVisible();
  expect(await screen.findByText("Online")).toBeVisible();
  expect(remoteMachinesSnapshot()).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Remove Mac Mini" }));
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(
    screen.getByRole("heading", { name: "Remove Mac Mini?" }),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Remove" }));
  expect(screen.getByText("No remote machines connected")).toBeVisible();
  expect(remoteMachinesSnapshot()).toHaveLength(0);
});

it("shows Host on this computer above Machines in the desktop app, off by default", async () => {
  const status = vi.fn().mockResolvedValue({
    supported: true,
    installKind: "none",
    running: false,
    healthy: false,
    guestPort: 8467,
    loopbackUrl: "ws://127.0.0.1:8467",
    tailscaleAvailable: false,
    tailscaleServeActive: false,
    hasUpToken: false,
    agents: [],
  });
  const up = vi.fn();
  localHost.controller = createLocalBuzzHostController({
    isTauri: () => true,
    status,
    up,
  });
  renderManager();

  const host = screen.getByRole("switch", { name: "Host on this computer" });
  expect(host).not.toBeChecked();
  expect(
    host.compareDocumentPosition(
      screen.getByRole("heading", { name: "Machines" }),
    ) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByText("No remote machines connected")).toBeVisible();
  // Opening the dialog only reads the state; nothing is installed or started.
  await waitFor(() => expect(status).toHaveBeenCalled());
  expect(up).not.toHaveBeenCalled();
});

it("returns to the list when editing is cancelled, focusing the row's Edit button", async () => {
  const user = userEvent.setup();
  renderManager();
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  await user.click(screen.getByRole("button", { name: "Connect and save" }));
  const edit = await screen.findByRole("button", { name: "Edit Mac Mini" });

  await user.click(edit);
  expect(screen.getByRole("heading", { name: "Edit Mac Mini" })).toBeVisible();
  expect(screen.getByLabelText("Pairing link or server address")).toHaveValue(
    "wss://mac-mini.example.org/_buzz-host",
  );
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Edit Mac Mini" })).toHaveFocus();
});

it("lets the user save an offline machine anyway when the initial probe fails", async () => {
  StubWebSocket.mode = "fail";
  const user = userEvent.setup();
  renderManager();

  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.type(
    screen.getByLabelText("Pairing link or server address"),
    "wss://offline-box.example.org/_buzz-host#token=bha_offline",
  );
  await user.click(screen.getByRole("button", { name: "Connect and save" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "connection refused",
  );
  await user.click(screen.getByRole("button", { name: "Save anyway" }));

  expect(await screen.findByText("Offline Box")).toBeVisible();
  expect(remoteMachinesSnapshot()).toHaveLength(1);
  expect(remoteMachinesSnapshot()[0]?.token).toBe("bha_offline");
});

it("moves a typed pairing link's token into the token field on blur, not while typing", async () => {
  const user = userEvent.setup();
  render(<MachineEditorDialog onClose={() => {}} />);

  const urlInput = screen.getByLabelText("Pairing link or server address");
  await user.type(urlInput, "wss://box.example.org/_buzz-host#token=bha_typed");
  // Typing is never interrupted mid-entry.
  expect(urlInput).toHaveValue(
    "wss://box.example.org/_buzz-host#token=bha_typed",
  );
  expect(urlInput).toHaveFocus();

  await user.tab();
  expect(urlInput).toHaveValue("wss://box.example.org/_buzz-host");
  expect(screen.getByText("Access token detected")).toBeVisible();
  // The token can still be reviewed or replaced.
  await user.click(screen.getByRole("button", { name: "Change" }));
  expect(screen.getByLabelText(/Access token/)).toHaveValue("bha_typed");
});

it("shows the manual address and an optional token field without CLI jargon", () => {
  render(<MachineEditorDialog onClose={() => {}} />);
  expect(screen.getByLabelText(/Access token/)).toHaveValue("");
  expect(screen.queryByText("Access token detected")).toBeNull();
  const form = screen.getByRole("dialog");
  expect(form.textContent).not.toMatch(
    /bha_|bhg_|buzz-host-tokens|Funnel|zrok/,
  );
});

it("adds a machine from the standalone dialog used by Create agent", async () => {
  const user = userEvent.setup();
  const onSaved = vi.fn();
  const onClose = vi.fn();
  render(<MachineEditorDialog onClose={onClose} onSaved={onSaved} />);

  expect(screen.getByRole("dialog", { name: /Add machine/ })).toBeVisible();
  await user.click(screen.getByLabelText("Pairing link or server address"));
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  await user.click(screen.getByRole("button", { name: "Connect and save" }));

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(onSaved).toHaveBeenCalledWith(
    expect.objectContaining({ name: "Mac Mini", token: "bha_secret123" }),
  );
});

it("renders Discovered and Iroh badges for an iroh-only machine and lets the user edit it without a wss:// URL", async () => {
  const user = userEvent.setup();
  addRemoteMachine({
    id: "m_iroh_only",
    name: "Omarchy Mesh",
    source: "discovered",
    platform: "linux",
    routes: [
      {
        type: "iroh",
        nodeId: "abcdef0123456789fedcba",
        endpointAddr: "eyJpZCI6ImFiYyJ9",
      },
    ],
  });

  renderManager();

  expect(screen.getByText("Omarchy Mesh")).toBeVisible();
  expect(screen.getByText("Linux")).toBeVisible();
  expect(screen.getByText("Iroh")).toBeVisible();
  expect(screen.getByText("Discovered")).toBeVisible();
  expect(screen.getByText("abcdef012345…")).toBeVisible();
  expect(screen.queryByText("WSS")).toBeNull();

  await user.click(screen.getByRole("button", { name: "Edit Omarchy Mesh" }));
  expect(
    screen.getByRole("heading", { name: "Edit Omarchy Mesh" }),
  ).toBeVisible();
  expect(screen.getByLabelText(/Pairing link or server address/)).toHaveValue(
    "",
  );

  await user.clear(screen.getByLabelText(/Machine name/));
  await user.type(screen.getByLabelText(/Machine name/), "Omarchy Studio");
  await user.type(screen.getByLabelText(/Access token/), "bha_iroh_secret");
  await user.click(screen.getByRole("button", { name: "Save" }));

  // In non-Tauri jsdom, probing an Iroh-only machine fails gracefully and offers Save anyway.
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /Iroh tunnel is unavailable/,
  );
  await user.click(screen.getByRole("button", { name: "Save anyway" }));

  expect(await screen.findByText("Omarchy Studio")).toBeVisible();
  const saved = remoteMachinesSnapshot()[0];
  expect(saved).toMatchObject({
    id: "m_iroh_only",
    name: "Omarchy Studio",
    url: "",
    token: "bha_iroh_secret",
    routes: [
      {
        type: "iroh",
        nodeId: "abcdef0123456789fedcba",
        endpointAddr: "eyJpZCI6ImFiYyJ9",
      },
    ],
  });
});

it("shows the active WSS badge for a wss-backed machine when online", async () => {
  const user = userEvent.setup();
  renderManager();

  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  await user.click(screen.getByRole("button", { name: "Connect and save" }));

  expect(await screen.findByText("Online")).toBeVisible();
  expect(screen.getByText("WSS")).toBeVisible();
  expect(screen.queryByText("Discovered")).toBeNull();
});

it("promotes a matching discovered card in place instead of creating a duplicate when adding manually", async () => {
  const hostUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  addRemoteMachine({
    id: hostUuid,
    name: "mac-mini",
    source: "discovered",
    platform: "darwin",
    routes: [
      {
        type: "iroh",
        nodeId: "node-mac-1234",
        endpointAddr: "eyJpZCI6Im1hYyJ9",
      },
      { type: "wss", url: "wss://mac-mini.example.org/_buzz-host" },
    ],
  });

  const user = userEvent.setup();
  renderManager();

  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  await user.click(screen.getByRole("button", { name: "Connect and save" }));

  expect(await screen.findByText("Mac Mini")).toBeVisible();
  const machines = remoteMachinesSnapshot();
  expect(machines).toHaveLength(1);
  expect(machines[0]).toMatchObject({
    id: hostUuid,
    name: "Mac Mini",
    source: "manual",
    url: "wss://mac-mini.example.org/_buzz-host",
    token: "bha_secret123",
  });
  expect(machines[0]?.routes).toEqual([
    {
      type: "iroh",
      nodeId: "node-mac-1234",
      endpointAddr: "eyJpZCI6Im1hYyJ9",
    },
    { type: "wss", url: "wss://mac-mini.example.org/_buzz-host" },
  ]);
});

it("keeps a tokened discovered card separate when adding a tokenless admin URL for the same host", async () => {
  const hostUuid = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
  StubWebSocket.helloExtra = { machineId: hostUuid };
  addRemoteMachine({
    id: hostUuid,
    name: "mac-mini",
    source: "discovered",
    url: "wss://mac-mini.example.org/_buzz-host",
    token: "bha_guest",
  });

  const user = userEvent.setup();
  renderManager();

  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.paste("wss://mac-mini.example.org:8447");
  await user.click(screen.getByRole("button", { name: "Connect and save" }));

  await waitFor(() =>
    expect(
      remoteMachinesSnapshot().find((m) => m.id === hostUuid)?.source,
    ).toBe("manual"),
  );
  const machines = remoteMachinesSnapshot();
  expect(machines).toHaveLength(2);
  expect(machines.find((m) => m.id !== hostUuid)).toMatchObject({
    url: "wss://mac-mini.example.org:8447",
    token: "",
  });
  expect(machines.find((m) => m.id === hostUuid)).toMatchObject({
    url: "wss://mac-mini.example.org/_buzz-host",
    token: "bha_guest",
  });
});

it("sets up a machine over SSH, shows progress and the sign-in hint, and saves its forward", async () => {
  const user = userEvent.setup();
  tauri.isTauri.mockReturnValue(true);
  let finish: (() => void) | undefined;
  tauri.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "ssh_config_hosts") return ["mini", "work-box"];
    if (cmd === "ssh_machine_setup") {
      const progress = args?.onProgress as {
        onmessage?: (event: unknown) => void;
      };
      progress.onmessage?.({ kind: "step", step: "connect" });
      progress.onmessage?.({ kind: "step", step: "start" });
      progress.onmessage?.({ kind: "log", line: "starting buzz-host" });
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {
        version: "0.1.0",
        url: "ws://127.0.0.1:8467",
        token: "bha_ssh",
        previousVersion: "0.1.0",
        installed: false,
        platform: "darwin",
        tunnelPort: 8467,
      };
    }
    if (cmd === "ssh_tunnel_open")
      return {
        machineId: args?.machineId,
        state: "connected",
        localPort: 40123,
      };
    return undefined;
  });
  renderManager();
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.click(screen.getByRole("tab", { name: "SSH" }));

  const host = screen.getByRole("combobox", { name: "SSH host" });
  await user.type(host, "-oProxyCommand=id");
  // The open host list hides the rest from assistive tech; a pointer click
  // still reaches the button.
  await user.click(
    screen.getByRole("button", { name: "Set up and save", hidden: true }),
  );
  expect(host).toHaveValue("-oProxyCommand=id");
  expect(
    screen.getByText("Enter a host from your ~/.ssh/config, or user@host."),
  ).toBeVisible();
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "ssh_machine_setup",
    expect.anything(),
  );

  await user.clear(host);
  await user.type(host, "mi");
  await user.click(await screen.findByRole("option", { name: "mini" }));
  expect(host).toHaveValue("mini");
  await user.click(screen.getByRole("button", { name: "Set up and save" }));
  expect(await screen.findByText("starting buzz-host")).toBeVisible();
  expect(screen.getByText("Start buzz-host")).toBeVisible();
  expect(tauri.invoke).toHaveBeenCalledWith(
    "ssh_machine_setup",
    expect.objectContaining({ target: "mini", releaseDir: null }),
  );
  finish?.();

  expect(
    await screen.findByText("buzz-host 0.1.0 is running on mini."),
  ).toBeVisible();
  expect(screen.getByRole("status").textContent).toContain("codex login");
  expect(remoteMachinesSnapshot()).toEqual([
    expect.objectContaining({
      name: "mini",
      token: "bha_ssh",
      url: "ws://127.0.0.1:40123",
      routes: [
        { type: "ssh", target: "mini", remotePort: 8467, localPort: 40123 },
      ],
    }),
  ]);

  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(await screen.findByText("SSH")).toBeVisible();
  expect(screen.getByText(/^mini · /)).toBeVisible();
});

it("opens Add machine prefilled from a buzz://pair link and saves only after the user confirms", async () => {
  const user = userEvent.setup();
  const pairing = parseMachinePairingLink(
    "buzz://pair?url=ws%3A%2F%2F127.0.0.1%3A8467&name=Studio#token=bha_0123456789abcdef",
  );
  if (!pairing) throw new Error("expected a pairing");
  offerMachinePairing(pairing);
  renderManager();

  const urlInput = await screen.findByLabelText(
    "Pairing link or server address",
  );
  expect(urlInput).toHaveValue("ws://127.0.0.1:8467");
  expect(screen.getByLabelText(/Machine name/)).toHaveValue("Studio");
  expect(screen.getByText("Access token detected")).toBeVisible();
  expect(screen.getByText(/Opened from a pairing link/)).toBeVisible();
  expect(peekMachinePairing()).toBeUndefined();
  // Nothing is saved until Connect and save.
  expect(remoteMachinesSnapshot()).toHaveLength(0);

  await user.click(screen.getByRole("button", { name: "Connect and save" }));
  expect(await screen.findByText("Studio")).toBeVisible();
  expect(remoteMachinesSnapshot()).toMatchObject([
    {
      name: "Studio",
      url: "ws://127.0.0.1:8467",
      token: "bha_0123456789abcdef",
    },
  ]);
});

it("cancelling a pairing link's Add machine saves nothing", async () => {
  const user = userEvent.setup();
  const pairing = parseMachinePairingLink(
    "buzz://pair?url=wss%3A%2F%2Fbox.example.org#token=bha_0123456789abcdef",
  );
  if (!pairing) throw new Error("expected a pairing");
  renderManager();
  expect(screen.getByText("No remote machines connected")).toBeVisible();
  // A link that arrives while the dialog is open shows too.
  offerMachinePairing(pairing);
  expect(
    await screen.findByLabelText("Pairing link or server address"),
  ).toHaveValue("wss://box.example.org");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByText("No remote machines connected")).toBeVisible();
  expect(remoteMachinesSnapshot()).toHaveLength(0);
});

it("refuses to switch a wss:// machine to plaintext ws:// when editing", async () => {
  const user = userEvent.setup();
  addRemoteMachine({
    name: "Box",
    url: "wss://box.example.org/_buzz-host",
    token: "bha_secret",
  });
  renderManager();
  await user.click(screen.getByRole("button", { name: "Edit Box" }));
  const urlInput = screen.getByLabelText("Pairing link or server address");
  await user.clear(urlInput);
  await user.type(urlInput, "ws://127.0.0.1:8467");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText(/paired over wss:\/\//)).toBeVisible();
  expect(remoteMachinesSnapshot()[0]?.url).toBe(
    "wss://box.example.org/_buzz-host",
  );
});

it("auto-attests machine.attest with a kind=30003 proof on explicit admin add/save and ignores older hosts", async () => {
  connectDiscoveryRelay();
  const user = userEvent.setup();
  const machinePubkey = "ab".repeat(32);
  const ownerPubkey = "11".repeat(32);
  const sig = "cd".repeat(64);
  const proof = ["auth", ownerPubkey, "kind=30003", sig];
  StubWebSocket.helloExtra = { machinePubkey };
  tauri.isTauri.mockReturnValue(true);
  tauri.invoke.mockImplementation(async (cmd) => {
    if (cmd === "identity_prepare_machine_discovery_authorization")
      return proof;
    return null;
  });

  renderManager();
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  await user.click(screen.getByRole("button", { name: "Connect and save" }));

  expect(await screen.findByText("Mac Mini")).toBeVisible();
  await waitFor(() => {
    expect(tauri.invoke).toHaveBeenCalledWith(
      "identity_prepare_machine_discovery_authorization",
      { machinePubkey },
    );
    expect(StubWebSocket.calls).toContainEqual({
      method: "machine.attest",
      params: { auth: proof, relay: "wss://relay.example.org" },
    });
  });

  // Older buzz-host lacking machine.attest still saves cleanly without error.
  StubWebSocket.calls = [];
  StubWebSocket.attestMode = "unsupported";
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.paste("wss://old-box.example.org/_buzz-host#token=bha_old123");
  await user.click(screen.getByRole("button", { name: "Connect and save" }));
  expect(await screen.findByText("Old Box")).toBeVisible();
  expect(remoteMachinesSnapshot()).toHaveLength(2);
});

it("does not auto-attest guest machines or passive refreshes", async () => {
  connectDiscoveryRelay();
  const user = userEvent.setup();
  const machinePubkey = "ab".repeat(32);
  StubWebSocket.helloExtra = { role: "guest", machinePubkey };
  tauri.isTauri.mockReturnValue(true);
  tauri.invoke.mockResolvedValue([
    "auth",
    "11".repeat(32),
    "kind=30003",
    "cd".repeat(64),
  ]);

  renderManager();
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await user.paste("wss://guest-box.example.org/_buzz-host#token=bhg_guest");
  await user.click(screen.getByRole("button", { name: "Connect and save" }));
  expect(await screen.findByText("Guest Box")).toBeVisible();
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "identity_prepare_machine_discovery_authorization",
    expect.anything(),
  );

  // Passive refresh on an admin machine never calls machine.attest either.
  StubWebSocket.helloExtra = { role: "admin", machinePubkey };
  StubWebSocket.calls = [];
  await user.click(screen.getByRole("button", { name: "Check Guest Box" }));
  expect(await screen.findByText("Online")).toBeVisible();
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "identity_prepare_machine_discovery_authorization",
    expect.anything(),
  );
  expect(
    StubWebSocket.calls.some((call) => call.method === "machine.attest"),
  ).toBe(false);
});
