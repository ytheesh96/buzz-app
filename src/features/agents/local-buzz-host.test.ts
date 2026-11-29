// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addRemoteMachine,
  remoteMachinesSnapshot,
  resetRemoteMachinesCache,
} from "./remote-machines";
import {
  adoptLocalBuzzHost,
  createLocalBuzzHostController,
  LOCAL_BUZZ_HOST_ENABLED_KEY,
  type LocalHostStatus,
  type LocalHostUpResult,
  startLocalBuzzHost,
} from "./local-buzz-host";

const MACHINE_PUBKEY = "a".repeat(64);

function makeStatus(
  overrides: {
    [K in keyof LocalHostStatus]?: LocalHostStatus[K] | undefined;
  } = {},
): LocalHostStatus {
  const base: LocalHostStatus = {
    supported: true,
    target: "linux-arm64",
    installKind: "portable",
    version: "0.1.0",
    running: true,
    healthy: true,
    guestPort: 8467,
    loopbackUrl: "ws://127.0.0.1:8467",
    url: "ws://127.0.0.1:8467",
    machineId: "machine-local-1",
    irohNodeId: "irohnode1234567890",
    tailscaleAvailable: true,
    tailscaleServeActive: false,
    hasUpToken: true,
    discovery: {
      enabled: true,
      relays: ["wss://relay.example.org"],
      attested: true,
    },
    agents: [],
  };
  return Object.fromEntries(
    Object.entries({ ...base, ...overrides }).filter(
      ([, v]) => v !== undefined,
    ),
  ) as LocalHostStatus;
}

function makeUp(
  overrides: {
    [K in keyof LocalHostUpResult]?: LocalHostUpResult[K] | undefined;
  } = {},
): LocalHostUpResult {
  const base: LocalHostUpResult = {
    installKind: "portable",
    installed: false,
    version: "0.1.0",
    url: "ws://127.0.0.1:8467",
    loopbackUrl: "ws://127.0.0.1:8467",
    token: "bha_local_admin_token",
    pubkey: "irohnode1234567890",
    machineId: "machine-local-1",
  };
  return Object.fromEntries(
    Object.entries({ ...base, ...overrides }).filter(
      ([, v]) => v !== undefined,
    ),
  ) as LocalHostUpResult;
}

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});

describe("adoptLocalBuzzHost", () => {
  it("adopts a local portable host on loopback and auto-attests it", async () => {
    const probeMachine = vi.fn().mockResolvedValue({
      machineId: "machine-local-1",
      machinePubkey: MACHINE_PUBKEY,
      platform: "linux",
      host: "m1",
      role: "admin",
      runtimes: ["claude", "codex"],
      agents: [],
    });
    const attestMachine = vi.fn().mockResolvedValue(true);
    const refreshMachine = vi.fn().mockResolvedValue(undefined);

    const result = await adoptLocalBuzzHost(makeUp(), {
      probeMachine,
      attestMachine,
      refreshMachine,
    });

    expect(result.machine).not.toBeNull();
    expect(result.machine?.name).toBe("m1");
    expect(result.machine?.url).toBe("ws://127.0.0.1:8467");
    expect(result.machine?.routes).toEqual([
      { type: "wss", url: "ws://127.0.0.1:8467" },
      { type: "iroh", nodeId: "irohnode1234567890" },
    ]);
    expect(result.attested).toBe(true);
    expect(result.pendingAttestation).toBeNull();
    expect(attestMachine).toHaveBeenCalledWith(
      expect.objectContaining({
        machinePubkey: MACHINE_PUBKEY,
        url: "ws://127.0.0.1:8467",
        allowLoopbackTunnel: false,
      }),
    );
    expect(refreshMachine).toHaveBeenCalledWith(result.machine?.id);
  });

  it("updates an existing wss:// machine in place without downgrading to ws://", async () => {
    const existing = addRemoteMachine({
      name: "Workstation",
      url: "wss://box.example.org/_buzz-host",
      token: "bha_old",
      machineId: "machine-local-1",
      routes: [
        { type: "wss", url: "wss://box.example.org/_buzz-host" },
        { type: "iroh", nodeId: "irohnode1234567890", endpointAddr: "addr123" },
      ],
    });
    expect(existing).not.toBeNull();

    const probeMachine = vi.fn().mockResolvedValue({
      machineId: "machine-local-1",
      machinePubkey: MACHINE_PUBKEY,
      platform: "linux",
      host: "box",
      role: "admin",
      agents: [],
    });
    const attestMachine = vi.fn().mockResolvedValue(true);
    const refreshMachine = vi.fn().mockResolvedValue(undefined);

    const result = await adoptLocalBuzzHost(makeUp(), {
      probeMachine,
      attestMachine,
      refreshMachine,
    });

    const machines = remoteMachinesSnapshot();
    expect(machines).toHaveLength(1);
    expect(result.machine?.id).toBe(existing?.id);
    expect(result.machine?.url).toBe("wss://box.example.org/_buzz-host");
    expect(result.machine?.token).toBe("bha_local_admin_token");
    expect(result.machine?.routes).toEqual([
      { type: "wss", url: "wss://box.example.org/_buzz-host" },
      { type: "iroh", nodeId: "irohnode1234567890", endpointAddr: "addr123" },
    ]);
  });

  it("handles an externally deployed host without an up-token without failing", async () => {
    const existing = addRemoteMachine({
      name: "Dev Box",
      url: "wss://dev.example.org/_buzz-host",
      token: "bha_existing",
      machineId: "machine-ext-1",
    });
    const refreshMachine = vi.fn().mockResolvedValue(undefined);

    const result = await adoptLocalBuzzHost(
      makeUp({
        installKind: "external",
        token: undefined,
        machineId: "machine-ext-1",
        url: "wss://dev.example.org/_buzz-host",
      }),
      { refreshMachine },
    );

    expect(result.machine?.id).toBe(existing?.id);
    expect(result.note).toContain("deploy.sh");
    expect(refreshMachine).toHaveBeenCalledWith(existing?.id);
  });
});

describe("createLocalBuzzHostController", () => {
  it("streams download progress, installs, adopts, and retries pending attestation once relays connect", async () => {
    let relays: readonly string[] = [];
    const seenPhases: string[] = [];

    const attestMachine = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const controller = createLocalBuzzHostController({
      isTauri: () => true,
      activeRelays: () => relays,
      status: vi.fn().mockResolvedValue(
        makeStatus({
          discovery: { enabled: true, relays: [], attested: false },
        }),
      ),
      up: vi.fn().mockImplementation(async ({ onProgress }) => {
        onProgress({ kind: "step", step: "downloading" });
        onProgress({
          kind: "download",
          downloadedBytes: 5_000_000,
          totalBytes: 10_000_000,
        });
        onProgress({ kind: "log", line: "checksum ok" });
        onProgress({ kind: "step", step: "installing" });
        onProgress({ kind: "step", step: "starting" });
        return makeUp({ installed: true });
      }),
      probeMachine: vi.fn().mockResolvedValue({
        machineId: "machine-local-1",
        machinePubkey: MACHINE_PUBKEY,
        platform: "linux",
        host: "m1",
        role: "admin",
        agents: [],
      }),
      attestMachine,
      refreshMachine: vi.fn().mockResolvedValue(undefined),
    });

    controller.subscribe(() => {
      seenPhases.push(controller.snapshot().phase);
    });

    await controller.setEnabled(true);

    expect(seenPhases).toContain("downloading");
    expect(seenPhases).toContain("installing");
    expect(seenPhases).toContain("starting");
    expect(seenPhases).toContain("adopting");
    expect(controller.snapshot().phase).toBe("running");
    expect(controller.snapshot().logs).toContain("checksum ok");
    expect(controller.snapshot().attested).toBe(false);

    // Relay becomes ready -> pending attestation runs once.
    relays = ["wss://relay.example.org"];
    await controller.tryPendingAttestation();
    expect(attestMachine).toHaveBeenCalledTimes(2);
    expect(controller.snapshot().attested).toBe(true);
  });

  it("updates publicGuestUrl while preserving the local loopback route when toggling Tailscale Serve on and off", async () => {
    const saved = addRemoteMachine({
      name: "m1",
      url: "ws://127.0.0.1:8467",
      token: "bha_local",
      machineId: "machine-local-1",
      routes: [
        { type: "wss", url: "ws://127.0.0.1:8467" },
        { type: "iroh", nodeId: "irohnode1234567890" },
      ],
    });
    expect(saved).not.toBeNull();

    const setTailscaleServe = vi
      .fn()
      .mockResolvedValueOnce(
        makeStatus({
          tailscaleServeActive: true,
          publicGuestUrl: "wss://m1.example.ts.net/_buzz-host",
          url: "wss://m1.example.ts.net/_buzz-host",
        }),
      )
      .mockResolvedValueOnce(
        makeStatus({
          tailscaleServeActive: false,
          publicGuestUrl: undefined,
          url: "ws://127.0.0.1:8467",
        }),
      );

    const controller = createLocalBuzzHostController({
      isTauri: () => true,
      setTailscaleServe,
      refreshMachine: vi.fn().mockResolvedValue(undefined),
    });

    await controller.setTailscaleServe(true);
    expect(remoteMachinesSnapshot()[0]?.url).toBe("ws://127.0.0.1:8467");
    expect(remoteMachinesSnapshot()[0]?.publicGuestUrl).toBe(
      "wss://m1.example.ts.net/_buzz-host",
    );
    expect(controller.snapshot().status?.tailscaleServeActive).toBe(true);

    await controller.setTailscaleServe(false);
    expect(remoteMachinesSnapshot()[0]?.url).toBe("ws://127.0.0.1:8467");
    expect(remoteMachinesSnapshot()[0]?.publicGuestUrl).toBeNull();
    expect(controller.snapshot().status?.tailscaleServeActive).toBe(false);
  });

  it("is off by default and starts nothing on app start until turned on", async () => {
    const status = vi.fn().mockResolvedValue(makeStatus({ running: false }));
    const up = vi.fn().mockResolvedValue(makeUp());
    const controller = createLocalBuzzHostController({
      isTauri: () => true,
      status,
      up,
    });

    expect(controller.snapshot().enabled).toBe(false);
    await controller.ensureRunningIfEnabled();
    expect(status).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();

    // Opening the dialog only reads the state.
    await controller.refresh();
    expect(up).not.toHaveBeenCalled();
    expect(controller.snapshot().phase).toBe("stopped");
  });

  it("persists the toggle: on installs and adopts, the next app start resumes it, off runs buzz-host down", async () => {
    const deps = {
      isTauri: () => true,
      status: vi.fn().mockResolvedValue(makeStatus()),
      up: vi.fn().mockResolvedValue(makeUp()),
      down: vi
        .fn()
        .mockResolvedValue({ installKind: "portable", stopped: true }),
      probeMachine: vi.fn().mockResolvedValue({
        machineId: "machine-local-1",
        machinePubkey: MACHINE_PUBKEY,
        host: "m1",
        role: "admin",
        agents: [],
      }),
      attestMachine: vi.fn().mockResolvedValue(true),
      refreshMachine: vi.fn().mockResolvedValue(undefined),
    } as const;

    const first = createLocalBuzzHostController(deps);
    await first.setEnabled(true);
    expect(localStorage.getItem(LOCAL_BUZZ_HOST_ENABLED_KEY)).toBe("true");
    expect(deps.up).toHaveBeenCalledOnce();
    expect(first.snapshot()).toMatchObject({
      enabled: true,
      phase: "running",
      attested: true,
    });
    expect(remoteMachinesSnapshot()).toHaveLength(1);
    first.dispose();

    const next = createLocalBuzzHostController(deps);
    expect(next.snapshot().enabled).toBe(true);
    await next.ensureRunningIfEnabled();
    expect(deps.up).toHaveBeenCalledTimes(2);
    // Adopting again updates the same machine.
    expect(remoteMachinesSnapshot()).toHaveLength(1);

    deps.status.mockResolvedValue(makeStatus({ running: false }));
    await next.setEnabled(false);
    expect(localStorage.getItem(LOCAL_BUZZ_HOST_ENABLED_KEY)).toBe("false");
    expect(deps.down).toHaveBeenCalledOnce();
    expect(next.snapshot()).toMatchObject({
      enabled: false,
      phase: "stopped",
    });
  });

  it("turning off during an install waits for it to finish, then stops", async () => {
    let finishUp!: () => void;
    const up = vi.fn().mockImplementation(
      () =>
        new Promise<LocalHostUpResult>((resolve) => {
          finishUp = () => resolve(makeUp({ token: undefined }));
        }),
    );
    const down = vi
      .fn()
      .mockResolvedValue({ installKind: "portable", stopped: true });
    const controller = createLocalBuzzHostController({
      isTauri: () => true,
      status: vi.fn().mockResolvedValue(makeStatus()),
      up,
      down,
      refreshMachine: vi.fn().mockResolvedValue(undefined),
    });

    const turningOn = controller.setEnabled(true);
    await vi.waitFor(() => expect(up).toHaveBeenCalledOnce());
    // Opening the dialog mid-install keeps the install's phase.
    await controller.refresh();
    expect(controller.snapshot().phase).toBe("checking");
    const turningOff = controller.setEnabled(false);
    expect(down).not.toHaveBeenCalled();
    finishUp();
    await Promise.all([turningOn, turningOff]);
    expect(down).toHaveBeenCalledOnce();
    expect(controller.snapshot().enabled).toBe(false);
  });

  it("leaves an externally deployed host running when turned off", async () => {
    const controller = createLocalBuzzHostController({
      isTauri: () => true,
      status: vi
        .fn()
        .mockResolvedValue(makeStatus({ installKind: "external" })),
      down: vi.fn().mockResolvedValue({
        installKind: "external",
        stopped: false,
        note: "This buzz-host was deployed outside Buzz (deploy.sh), so Buzz left it running.",
      }),
    });
    await controller.setEnabled(false);
    expect(controller.snapshot()).toMatchObject({
      enabled: false,
      phase: "running",
    });
  });

  it("reports unsupported cleanly on non-desktop environments", () => {
    const controller = createLocalBuzzHostController({ isTauri: () => false });
    expect(controller.snapshot().desktop).toBe(false);
    expect(controller.snapshot().phase).toBe("unsupported");
  });
});

describe("startLocalBuzzHost", () => {
  it("retries a pending proof on relay and community changes and only unsubscribes on cleanup", () => {
    const stopRelay = vi.fn();
    const stopCommunities = vi.fn();
    const relay = { subscribe: vi.fn(() => stopRelay) };
    const communityReader = { subscribe: vi.fn(() => stopCommunities) };
    const stop = startLocalBuzzHost({
      relay: relay as never,
      communityReader: communityReader as never,
    });
    expect(relay.subscribe).toHaveBeenCalledOnce();
    expect(communityReader.subscribe).toHaveBeenCalledOnce();
    stop();
    expect(stopRelay).toHaveBeenCalledOnce();
    expect(stopCommunities).toHaveBeenCalledOnce();
  });
});
