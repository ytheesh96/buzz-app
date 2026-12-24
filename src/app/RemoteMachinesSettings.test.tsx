// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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

// Add machine's "Use this computer" section reads one shared controller;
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

import { MachineEditorDialog, SelfHostedSetUp } from "./RemoteMachinesSettings";
import { ProviderDialog } from "../bundled/agents/ProviderDialog";
import { selfHostedProvider } from "../bundled/self-hosted-provider";
import type { RegisteredAgentType } from "../features/agents/service";
import { CloudIcon } from "../shared/design-system/icons";
import { createLocalBuzzHostController } from "../features/agents/local-buzz-host";
import { createRemoteMachineDiscovery } from "../features/agents/remote-machine-discovery";
import { machineConnection } from "../features/agents/machine-connection";
import { parseMachinePairingLink } from "../features/agents/machine-pairing";
import {
  addRemoteMachine,
  refreshRemoteMachine,
  remoteMachineStatusesSnapshot,
  remoteMachinesSnapshot,
  resetRemoteMachinesCache,
  subscribeRemoteMachines,
  SELF_HOSTED_TYPE_KEY,
} from "../features/agents/remote-machines";

class StubWebSocket {
  /** hang: never opens; refuse: closes before opening. */
  static mode: "ok" | "fail" | "hang" | "refuse" = "ok";
  static helloExtra: Record<string, unknown> = {};
  static attestMode: "ok" | "unsupported" = "ok";
  static calls: Array<{ method: string; params?: Record<string, unknown> }> =
    [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;

  constructor(_url: string) {
    if (StubWebSocket.mode === "hang") return;
    queueMicrotask(() => {
      if (this.closed) return;
      if (StubWebSocket.mode === "refuse") this.close();
      else this.onopen?.();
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

function renderSetUp(onClose = () => {}) {
  return render(
    <ProviderDialog
      type={selfHosted}
      finalFocus={createRef<HTMLElement>()}
      onClose={onClose}
    />,
  );
}

it("Set up adds a first machine in place from a 1-paste pairing link and closes", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  renderSetUp(onClose);

  expect(screen.getByRole("dialog", { name: "Self-hosted" })).toBeVisible();
  const urlInput = await screen.findByLabelText("Pairing link");
  await waitFor(() => expect(urlInput).toHaveFocus());
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  expect(urlInput).toHaveValue("wss://mac-mini.example.org/_buzz-host");
  expect(screen.getByLabelText(/Machine name/)).toHaveAttribute(
    "placeholder",
    "Mac Mini",
  );
  expect(screen.getByText(/^Link added/)).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Add machine" }));

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(remoteMachinesSnapshot()).toMatchObject([
    { name: "Mac Mini", token: "bha_secret123", platform: "darwin" },
  ]);
});

it("Set up sends you to the Machines page once machines exist", async () => {
  const user = userEvent.setup();
  addRemoteMachine({ name: "Box", url: "wss://box.example.org/_buzz-host" });
  await refreshRemoteMachine(remoteMachinesSnapshot()[0]?.id ?? "");
  StubWebSocket.mode = "fail";
  await refreshRemoteMachine(remoteMachinesSnapshot()[0]?.id ?? "");
  const onClose = vi.fn();
  const openMachines = vi.fn();
  render(<SelfHostedSetUp onClose={onClose} openMachines={openMachines} />);

  expect(screen.getByText(/Box is offline/)).toBeVisible();
  expect(screen.queryByLabelText("Pairing link")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Open Machines" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(openMachines).toHaveBeenCalledOnce();
});

it("lets the user save an offline machine anyway when the initial probe fails", async () => {
  StubWebSocket.mode = "fail";
  const user = userEvent.setup();
  render(<MachineEditorDialog onClose={() => {}} />);

  await user.type(
    screen.getByLabelText("Pairing link"),
    "wss://offline-box.example.org/_buzz-host#token=bha_offline",
  );
  await user.click(screen.getByRole("button", { name: "Add machine" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "connection refused",
  );
  await user.click(screen.getByRole("button", { name: "Save anyway" }));

  await waitFor(() => expect(remoteMachinesSnapshot()).toHaveLength(1));
  expect(remoteMachinesSnapshot()[0]).toMatchObject({
    name: "Offline Box",
    token: "bha_offline",
  });
});

it("keeps Cancel working while Add machine connects, and a cancelled check saves nothing", async () => {
  StubWebSocket.mode = "hang";
  const user = userEvent.setup();
  const onClose = vi.fn();
  render(<MachineEditorDialog onClose={onClose} />);
  await user.click(screen.getByLabelText("Pairing link"));
  await user.paste("wss://slow-box.example.org/_buzz-host#token=bha_slow");
  await user.click(screen.getByRole("button", { name: "Add machine" }));

  expect(await screen.findByRole("status")).toHaveTextContent("Connecting…");
  const cancel = screen.getByRole("button", { name: "Cancel" });
  expect(cancel).toBeEnabled();
  await user.click(cancel);
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(remoteMachinesSnapshot()).toHaveLength(0);
});

it("says plainly when nothing answers at the address, and still offers Save anyway", async () => {
  StubWebSocket.mode = "refuse";
  const user = userEvent.setup();
  render(<MachineEditorDialog onClose={() => {}} />);
  await user.click(screen.getByLabelText("Pairing link"));
  await user.paste("wss://off-box.example.org/_buzz-host#token=bha_off");
  await user.click(screen.getByRole("button", { name: "Add machine" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Nothing answered at this address. Check that the machine is on and set up to run agents.",
  );
  expect(screen.getByRole("button", { name: "Save anyway" })).toBeVisible();
});

it("offers Use this computer in Add machine, turning hosting on only after it says what happens", async () => {
  const up = vi.fn().mockResolvedValue({ ok: true });
  localHost.controller = createLocalBuzzHostController({
    isTauri: () => true,
    status: vi.fn().mockResolvedValue({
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
    }),
    up,
  });
  const user = userEvent.setup();
  const onUseThisComputer = vi.fn();
  const onClose = vi.fn();
  render(
    <MachineEditorDialog
      onClose={onClose}
      onUseThisComputer={onUseThisComputer}
    />,
  );
  // Connecting another computer stays available, with where a link comes from.
  expect(screen.getByLabelText("Pairing link")).toBeVisible();
  expect(
    screen.getByRole("button", { name: "How do I get a pairing link?" }),
  ).toBeVisible();

  await user.click(await screen.findByRole("button", { name: "Turn on" }));
  const confirm = screen.getByRole("alertdialog", {
    name: "Run agents on this computer?",
  });
  expect(confirm).toHaveTextContent(/downloads a service/);
  expect(up).not.toHaveBeenCalled();
  await user.click(within(confirm).getByRole("button", { name: "Turn on" }));
  await waitFor(() => expect(up).toHaveBeenCalled());
  expect(onUseThisComputer).toHaveBeenCalled();
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

it("moves a typed pairing link's token into the token field on blur, not while typing", async () => {
  const user = userEvent.setup();
  render(<MachineEditorDialog onClose={() => {}} />);

  const urlInput = screen.getByLabelText("Pairing link");
  await user.type(urlInput, "wss://box.example.org/_buzz-host#token=bha_typed");
  // Typing is never interrupted mid-entry.
  expect(urlInput).toHaveValue(
    "wss://box.example.org/_buzz-host#token=bha_typed",
  );
  expect(urlInput).toHaveFocus();

  await user.tab();
  expect(urlInput).toHaveValue("wss://box.example.org/_buzz-host");
  expect(screen.getByText(/^Link added/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Advanced" }));
  // The token can still be reviewed or replaced.
  await user.click(screen.getByRole("button", { name: "Change" }));
  expect(screen.getByLabelText(/Access token/)).toHaveValue("bha_typed");
});

it("keeps the address and token under Advanced, and adds a machine from them", async () => {
  const user = userEvent.setup();
  render(<MachineEditorDialog onClose={() => {}} />);
  expect(screen.getByLabelText("Pairing link")).toHaveAttribute(
    "placeholder",
    "Paste a pairing link",
  );
  expect(screen.queryByLabelText(/Access token/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Advanced" }));
  expect(screen.getByRole("dialog").textContent).not.toMatch(
    /bha_|bhg_|buzz-host-tokens|Funnel|zrok/,
  );
  const address = screen.getByLabelText(/Machine address/);
  // An address that can't be used is reported where it was typed.
  await user.type(address, "https://");
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await waitFor(() => expect(address).toHaveFocus());
  expect(address).toHaveAttribute("aria-invalid", "true");
  await user.clear(address);
  await user.type(address, "wss://mac-mini.example.org/_buzz-host");
  await user.type(screen.getByLabelText(/Access token/), "bha_typed");
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await waitFor(() =>
    expect(remoteMachinesSnapshot()).toMatchObject([
      { url: "wss://mac-mini.example.org/_buzz-host", token: "bha_typed" },
    ]),
  );
});

it("opens Advanced to show what is wrong with an address typed there", async () => {
  const user = userEvent.setup();
  render(<MachineEditorDialog onClose={() => {}} />);
  const advanced = screen.getByRole("button", { name: "Advanced" });
  await user.click(advanced);
  await user.type(screen.getByLabelText(/Machine address/), "https://");
  await user.click(advanced);
  expect(screen.queryByLabelText(/Machine address/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  const address = await screen.findByLabelText(/Machine address/);
  expect(address).toHaveValue("https://");
  expect(address).toHaveAttribute("aria-invalid", "true");
  await waitFor(() => expect(address).toHaveFocus());
  expect(remoteMachinesSnapshot()).toHaveLength(0);
});

it.each(["Pairing link", "Machine address"])(
  "drops a pasted link's token once another address is typed in %s",
  async (field) => {
    const user = userEvent.setup();
    render(<MachineEditorDialog onClose={() => {}} />);
    const link = screen.getByLabelText("Pairing link");
    await user.click(link);
    await user.paste("wss://a.example.org/_buzz-host#token=bha_a");
    expect(screen.getByText(/^Link added/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    const input = screen.getByLabelText(new RegExp(field));
    await user.clear(input);
    await user.type(input, "wss://b.example.org/_buzz-host");
    expect(screen.queryByText(/^Link added/)).toBeNull();
    expect(screen.getByLabelText(/Access token/)).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Add machine" }));
    await waitFor(() =>
      expect(remoteMachinesSnapshot()).toMatchObject([
        { url: "wss://b.example.org/_buzz-host", token: "" },
      ]),
    );
  },
);

it("adds a machine from the standalone dialog used by Create agent", async () => {
  const user = userEvent.setup();
  const onSaved = vi.fn();
  const onClose = vi.fn();
  render(<MachineEditorDialog onClose={onClose} onSaved={onSaved} />);

  expect(screen.getByRole("dialog", { name: /Add machine/ })).toBeVisible();
  await user.click(screen.getByLabelText("Pairing link"));
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  await user.click(screen.getByRole("button", { name: "Add machine" }));

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(onSaved).toHaveBeenCalledWith(
    expect.objectContaining({ name: "Mac Mini", token: "bha_secret123" }),
  );
});

it("edits an iroh-only machine without a wss:// URL", async () => {
  const user = userEvent.setup();
  const machine = addRemoteMachine({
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

  render(<MachineEditorDialog machine={machine} onClose={() => {}} />);

  expect(
    screen.getByRole("dialog", { name: /Edit Omarchy Mesh/ }),
  ).toBeVisible();
  expect(screen.getByLabelText(/Pairing link or machine address/)).toHaveValue(
    "",
  );

  await user.clear(screen.getByLabelText(/Machine name/));
  await user.type(screen.getByLabelText(/Machine name/), "Omarchy Studio");
  await user.type(screen.getByLabelText(/Access token/), "bha_iroh_secret");
  await user.click(screen.getByRole("button", { name: "Save" }));

  // In non-Tauri jsdom, probing an Iroh-only machine fails gracefully and offers Save anyway.
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /can't use this machine's private link/,
  );
  await user.click(screen.getByRole("button", { name: "Save anyway" }));

  await waitFor(() =>
    expect(remoteMachinesSnapshot()[0]?.name).toBe("Omarchy Studio"),
  );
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

it.each([
  ["with its private link", true],
  ["without a link it doesn't call its own", false],
])(
  "promotes a matching discovered card in place instead of creating a duplicate when adding manually, %s",
  async (_what, own) => {
    const node = "ab".repeat(32);
    const endpointAddr = btoa(JSON.stringify({ id: node }));
    StubWebSocket.helloExtra = { irohNodeId: own ? node : "cd".repeat(32) };
    const hostUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    addRemoteMachine({
      id: hostUuid,
      name: "mac-mini",
      source: "discovered",
      platform: "darwin",
      routes: [
        {
          type: "iroh",
          nodeId: node,
          endpointAddr,
        },
        { type: "wss", url: "wss://mac-mini.example.org/_buzz-host" },
      ],
    });

    const user = userEvent.setup();
    render(<MachineEditorDialog onClose={() => {}} />);

    await user.click(screen.getByLabelText("Pairing link"));
    await user.paste(
      "wss://mac-mini.example.org/_buzz-host#token=bha_secret123",
    );
    await user.click(screen.getByRole("button", { name: "Add machine" }));

    await waitFor(() =>
      expect(remoteMachinesSnapshot()[0]?.name).toBe("Mac Mini"),
    );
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
      ...(own ? [{ type: "iroh", nodeId: node, endpointAddr }] : []),
      { type: "wss", url: "wss://mac-mini.example.org/_buzz-host" },
    ]);
  },
);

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
  render(<MachineEditorDialog onClose={() => {}} />);

  await user.click(screen.getByLabelText("Pairing link"));
  await user.paste("wss://mac-mini.example.org:8447");
  await user.click(screen.getByRole("button", { name: "Add machine" }));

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

it("opens Add machine prefilled from a buzz://pair link and saves only after the user confirms", async () => {
  const user = userEvent.setup();
  const pairing = parseMachinePairingLink(
    "buzz://pair?url=ws%3A%2F%2F127.0.0.1%3A8467&name=Studio#token=bha_0123456789abcdef",
  );
  if (!pairing) throw new Error("expected a pairing");
  render(<MachineEditorDialog pairing={pairing} onClose={() => {}} />);

  const urlInput = await screen.findByLabelText("Pairing link");
  expect(urlInput).toHaveValue("ws://127.0.0.1:8467");
  expect(screen.getByLabelText(/Machine name/)).toHaveValue("Studio");
  expect(screen.getByText(/^Link added/)).toBeVisible();
  expect(screen.getByText(/Opened from a pairing link/)).toBeVisible();
  // Nothing is saved until Add machine.
  expect(remoteMachinesSnapshot()).toHaveLength(0);

  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await waitFor(() =>
    expect(remoteMachinesSnapshot()).toMatchObject([
      {
        name: "Studio",
        url: "ws://127.0.0.1:8467",
        token: "bha_0123456789abcdef",
      },
    ]),
  );
});

it("cancelling a pairing link's Add machine saves nothing", async () => {
  const user = userEvent.setup();
  const pairing = parseMachinePairingLink(
    "buzz://pair?url=wss%3A%2F%2Fbox.example.org#token=bha_0123456789abcdef",
  );
  if (!pairing) throw new Error("expected a pairing");
  const onClose = vi.fn();
  render(<MachineEditorDialog pairing={pairing} onClose={onClose} />);
  expect(await screen.findByLabelText("Pairing link")).toHaveValue(
    "wss://box.example.org",
  );
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(remoteMachinesSnapshot()).toHaveLength(0);
});

it("refuses to switch a wss:// machine to plaintext ws:// when editing", async () => {
  const user = userEvent.setup();
  const machine = addRemoteMachine({
    name: "Box",
    url: "wss://box.example.org/_buzz-host",
    token: "bha_secret",
  });
  render(<MachineEditorDialog machine={machine} onClose={() => {}} />);
  const urlInput = screen.getByLabelText("Pairing link or machine address");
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

  const view = render(<MachineEditorDialog onClose={() => {}} />);
  await user.click(screen.getByLabelText("Pairing link"));
  await user.paste("wss://mac-mini.example.org/_buzz-host#token=bha_secret123");
  await user.click(screen.getByRole("button", { name: "Add machine" }));

  await waitFor(() => expect(remoteMachinesSnapshot()).toHaveLength(1));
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
  view.unmount();
  render(<MachineEditorDialog onClose={() => {}} />);
  await user.click(screen.getByLabelText("Pairing link"));
  await user.paste("wss://old-box.example.org/_buzz-host#token=bha_old123");
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await waitFor(() => expect(remoteMachinesSnapshot()).toHaveLength(2));
  expect(remoteMachinesSnapshot()[1]?.name).toBe("Old Box");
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

  render(<MachineEditorDialog onClose={() => {}} />);
  await user.click(screen.getByLabelText("Pairing link"));
  await user.paste("wss://guest-box.example.org/_buzz-host#token=bhg_guest");
  await user.click(screen.getByRole("button", { name: "Add machine" }));
  await waitFor(() =>
    expect(remoteMachinesSnapshot()[0]?.name).toBe("Guest Box"),
  );
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "identity_prepare_machine_discovery_authorization",
    expect.anything(),
  );

  // Passive refresh on an admin machine never calls machine.attest either.
  StubWebSocket.helloExtra = { role: "admin", machinePubkey };
  StubWebSocket.calls = [];
  const guest = remoteMachinesSnapshot()[0];
  if (!guest) throw new Error("expected the guest machine");
  await refreshRemoteMachine(guest.id);
  expect(remoteMachineStatusesSnapshot()[guest.id]?.state).toBe("online");
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "identity_prepare_machine_discovery_authorization",
    expect.anything(),
  );
  expect(
    StubWebSocket.calls.some((call) => call.method === "machine.attest"),
  ).toBe(false);
});

it.each([
  ["its own", "ab", 2],
  ["another", "cd", 1],
  ["none", undefined, 1],
])(
  "keeps only the machine's own private link when its token is replaced, it names %s",
  async (_what, named, kept) => {
    const url = "wss://mac-mini.example.org/_buzz-host";
    const node = "ab".repeat(32);
    StubWebSocket.helloExtra = named ? { irohNodeId: named.repeat(32) } : {};
    const machine = addRemoteMachine({
      name: "Mac Mini",
      token: "bha_old",
      routes: [
        {
          type: "iroh",
          nodeId: node,
          endpointAddr: btoa(JSON.stringify({ id: node })),
        },
        { type: "wss", url },
      ],
    });
    const user = userEvent.setup();
    render(<MachineEditorDialog machine={machine} onClose={() => {}} />);
    const field = screen.getByLabelText(/Pairing link/);
    await user.clear(field);
    await user.click(field);
    await user.paste(`${url}#token=bha_new`);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(remoteMachinesSnapshot()[0]?.token).toBe("bha_new"),
    );
    expect(remoteMachinesSnapshot()[0]?.routes).toHaveLength(kept);
  },
);

it("goes online again after a reinstalled machine on a tunnel is saved", async () => {
  const url = "ws://127.0.0.1:9000";
  StubWebSocket.helloExtra = { machineId: "new" };
  const machine = addRemoteMachine({
    name: "Studio",
    token: "bha_studio",
    machineId: "old",
    routes: [
      {
        type: "iroh",
        nodeId: "ab".repeat(32),
        endpointAddr: btoa(JSON.stringify({ id: "ab".repeat(32) })),
      },
      { type: "wss", url },
    ],
  });
  await refreshRemoteMachine(machine.id);
  expect(remoteMachineStatusesSnapshot()[machine.id]?.state).toBe("offline");
  const user = userEvent.setup();
  render(<MachineEditorDialog machine={machine} onClose={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(remoteMachineStatusesSnapshot()[machine.id]?.state).toBe("online"),
  );
});

it("moves readers to the new connection when a machine that is off is saved anyway", async () => {
  StubWebSocket.mode = "fail";
  const machine = addRemoteMachine({
    name: "Box",
    url: "wss://box.example.org",
    token: "bha_box",
  });
  const connection = () => {
    const [saved] = remoteMachinesSnapshot();
    return saved && machineConnection(saved);
  };
  const before = connection();
  let followed = before;
  const stop = subscribeRemoteMachines(() => {
    followed = connection();
  });
  const user = userEvent.setup();
  render(<MachineEditorDialog machine={machine} onClose={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await user.click(await screen.findByRole("button", { name: "Save anyway" }));
  await waitFor(() =>
    expect(remoteMachineStatusesSnapshot()[machine.id]?.state).toBe("offline"),
  );
  stop();
  expect(connection()).not.toBe(before);
  expect(followed).toBe(connection());
});
