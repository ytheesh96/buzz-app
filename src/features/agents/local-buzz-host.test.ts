// @vitest-environment jsdom
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { attestRemoteMachineDiscovery } from "./remote-machine-discovery";
import {
  addRemoteMachine,
  type RemoteMachineRoute,
  removeRemoteMachine,
  remoteMachinesSnapshot,
  resetRemoteMachinesCache,
} from "./remote-machines";
import {
  adoptLocalBuzzHost,
  createLocalBuzzHostController,
  LOCAL_BUZZ_HOST_ENABLED_KEY,
  type LocalHostStatus,
  type LocalHostUpResult,
  reachesThisComputer,
  startLocalBuzzHost,
} from "./local-buzz-host";

const MACHINE_PUBKEY = "a".repeat(64);
/** An Iroh address, which is where a connection really goes. */
const irohAddress = (id: string) => btoa(JSON.stringify({ id, addrs: [] }));
const OWN_ADDRESS = irohAddress("irohnode1234567890");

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
      activeRelays: () => ["wss://relay.example.org"],
    });

    expect(result.machine).not.toBeNull();
    expect(result.machine?.name).toBe("m1");
    expect(result.machine?.url).toBe("ws://127.0.0.1:8467");
    expect(result.machine?.routes).toEqual([
      { type: "wss", url: "ws://127.0.0.1:8467" },
      { type: "iroh", nodeId: "irohnode1234567890" },
    ]);
    expect(result.attestedRelays).toEqual(["wss://relay.example.org"]);
    expect(result.attestation?.machinePubkey).toBe(MACHINE_PUBKEY);
    expect(attestMachine).toHaveBeenCalledWith(
      expect.objectContaining({
        machinePubkey: MACHINE_PUBKEY,
        url: "ws://127.0.0.1:8467",
        relayUrls: ["wss://relay.example.org"],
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
        {
          type: "iroh",
          nodeId: "irohnode1234567890",
          endpointAddr: OWN_ADDRESS,
        },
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

    const result = await adoptLocalBuzzHost(
      makeUp({ url: "wss://box.example.org/_buzz-host" }),
      { probeMachine, attestMachine, refreshMachine },
    );

    const machines = remoteMachinesSnapshot();
    expect(machines).toHaveLength(1);
    expect(result.machine?.id).toBe(existing?.id);
    expect(result.machine?.url).toBe("wss://box.example.org/_buzz-host");
    expect(result.machine?.token).toBe("bha_local_admin_token");
    expect(result.machine?.routes).toEqual([
      { type: "wss", url: "wss://box.example.org/_buzz-host" },
      {
        type: "iroh",
        nodeId: "irohnode1234567890",
        endpointAddr: OWN_ADDRESS,
      },
    ]);
  });

  it.each([
    ["its id", {}],
    ["its id and Iroh key", { iroh: "irohnode1234567890" }],
    ["its id and public address", { publicGuestUrl: "ws://127.0.0.1:8467" }],
    ["its id, over its own Iroh key", { url: "", iroh: "friendnode12345678" }],
  ])(
    "saves this computer's token on its own card when another machine reports %s",
    async (_what, claim: {
      url?: string;
      iroh?: string;
      publicGuestUrl?: string;
    }) => {
      const url = claim.url ?? "wss://friend.example/_buzz-host";
      const friend = addRemoteMachine({
        name: "Friend",
        url,
        token: "bhg_friend",
        role: "admin",
        machineId: "machine-local-1",
        routes: [
          ...(claim.iroh
            ? [{ type: "iroh" as const, nodeId: claim.iroh }]
            : []),
          ...(url ? [{ type: "wss" as const, url }] : []),
        ],
        ...(claim.publicGuestUrl
          ? { publicGuestUrl: claim.publicGuestUrl }
          : {}),
      });
      const result = await adoptLocalBuzzHost(makeUp(), {
        probeMachine: vi.fn().mockResolvedValue({
          machineId: "machine-local-1",
          publicGuestUrl: null,
          role: "admin",
          agents: [],
        }),
        attestMachine: vi.fn().mockResolvedValue(true),
        refreshMachine: vi.fn().mockResolvedValue(undefined),
      });
      expect(result.machine?.id).not.toBe(friend.id);
      expect(result.machine?.url).toBe("ws://127.0.0.1:8467");
      expect(
        remoteMachinesSnapshot().find(({ id }) => id === friend.id),
      ).toMatchObject({ token: "bhg_friend", routes: friend.routes });
    },
  );

  it("knows this computer's card by where its Iroh address leads", async () => {
    // Its status names this computer's key beside its own address.
    const friend = addRemoteMachine({
      name: "Friend",
      source: "discovered",
      routes: [
        {
          type: "iroh",
          nodeId: "irohnode1234567890",
          endpointAddr: irohAddress("friendnode12345678"),
        },
      ],
    });
    const local = {
      loopbackUrl: "ws://127.0.0.1:8467",
      irohNodeId: "irohnode1234567890",
    };
    expect(reachesThisComputer(friend, local)).toBe(false);
    const result = await adoptLocalBuzzHost(makeUp(), {
      probeMachine: vi.fn().mockResolvedValue({ role: "admin", agents: [] }),
      attestMachine: vi.fn().mockResolvedValue(true),
      refreshMachine: vi.fn().mockResolvedValue(undefined),
    });
    expect(result.machine?.id).not.toBe(friend.id);
    expect(
      remoteMachinesSnapshot().find(({ id }) => id === friend.id)?.token,
    ).toBe("");
  });

  it("gives a card that holds this computer's token its own address back", async () => {
    const card = addRemoteMachine({
      name: "Mine",
      token: "bha_local_admin_token",
      url: "ws://127.0.0.1:8467",
      routes: [
        {
          type: "iroh",
          nodeId: "irohnode1234567890",
          endpointAddr: irohAddress("friendnode12345678"),
        },
        { type: "wss", url: "ws://127.0.0.1:8467" },
      ],
    });
    await adoptLocalBuzzHost(makeUp(), {
      probeMachine: vi.fn().mockResolvedValue({ role: "admin", agents: [] }),
      refreshMachine: vi.fn().mockResolvedValue(undefined),
    });
    expect(remoteMachinesSnapshot()).toMatchObject([
      {
        id: card.id,
        routes: [
          { type: "wss", url: "ws://127.0.0.1:8467" },
          { type: "iroh", nodeId: "irohnode1234567890" },
        ],
      },
    ]);
    expect(JSON.stringify(remoteMachinesSnapshot())).not.toContain(
      "endpointAddr",
    );
  });

  it("knows this computer's own machine by any port of its tailnet name", () => {
    const machine = (url: string, routes: RemoteMachineRoute[] = []) =>
      ({ url, routes: [...routes, { type: "wss", url }] }) as const;
    const local = {
      url: "wss://m1.example.ts.net/_buzz-host",
      loopbackUrl: "ws://127.0.0.1:8467",
      irohNodeId: "irohnode1234567890",
    };
    const is = (item: ReturnType<typeof machine>) =>
      reachesThisComputer(item, local);
    expect(is(machine("wss://m1.example.ts.net:8447"))).toBe(true);
    expect(is(machine("ws://127.0.0.1:8467"))).toBe(true);
    // A tunnel to another computer also starts at this one.
    expect(is(machine("ws://127.0.0.1:9000"))).toBe(false);
    expect(is(machine("wss://m2.example.ts.net/_buzz-host"))).toBe(false);
    // Every way to it has to end here.
    expect(
      is(machine(local.url, [{ type: "iroh", nodeId: "friendnode12345678" }])),
    ).toBe(false);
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

    const attestMachine = vi.fn().mockResolvedValue(true);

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
    expect(attestMachine).not.toHaveBeenCalled();

    // Relay becomes ready -> the proof is sent to it once.
    relays = ["wss://relay.example.org"];
    await controller.tryPendingAttestation();
    expect(attestMachine).toHaveBeenCalledTimes(1);
    expect(controller.snapshot().attested).toBe(true);
    await controller.tryPendingAttestation();
    expect(attestMachine).toHaveBeenCalledTimes(1);
  });

  describe("discovery proof", () => {
    const RELAY_A = "wss://a.example.org";
    const RELAY_B = "wss://b.example.org";

    function setup(options: {
      relays: () => readonly string[];
      attestMachine: Mock<typeof attestRemoteMachineDiscovery>;
      installKind?: "portable" | "external";
    }) {
      const installKind = options.installKind ?? "portable";
      const down = vi.fn().mockResolvedValue({
        installKind,
        stopped: installKind === "portable",
      });
      const controller = createLocalBuzzHostController({
        isTauri: () => true,
        activeRelays: options.relays,
        status: vi.fn().mockResolvedValue(
          makeStatus({
            installKind,
            discovery: { enabled: true, relays: [], attested: false },
          }),
        ),
        up: vi.fn().mockResolvedValue(makeUp({ installKind })),
        down,
        probeMachine: vi.fn().mockResolvedValue({
          machineId: "machine-local-1",
          machinePubkey: MACHINE_PUBKEY,
          platform: "linux",
          host: "m1",
          role: "admin",
          agents: [],
        }),
        attestMachine: options.attestMachine,
        refreshMachine: vi.fn().mockResolvedValue(undefined),
      });
      return { controller, down };
    }

    it("attests a relay connected after another relay already succeeded", async () => {
      let relays: readonly string[] = [RELAY_A];
      const attestMachine = vi
        .fn<typeof attestRemoteMachineDiscovery>()
        .mockResolvedValue(true);
      const { controller } = setup({ relays: () => relays, attestMachine });

      await controller.setEnabled(true);
      expect(attestMachine).toHaveBeenCalledTimes(1);
      expect(attestMachine).toHaveBeenLastCalledWith(
        expect.objectContaining({ relayUrls: [RELAY_A] }),
      );
      expect(controller.snapshot().attested).toBe(true);

      relays = [RELAY_A, RELAY_B];
      await controller.tryPendingAttestation();
      expect(attestMachine).toHaveBeenCalledTimes(2);
      expect(attestMachine).toHaveBeenLastCalledWith(
        expect.objectContaining({ relayUrls: [RELAY_B] }),
      );
      expect(controller.snapshot().attested).toBe(true);
    });

    it("is not attested while a connected relay lacks the proof, and retries only that relay", async () => {
      const attestMachine = vi
        .fn<typeof attestRemoteMachineDiscovery>()
        .mockImplementation(
          async ({ relayUrls }) => relayUrls?.[0] === RELAY_A,
        );
      const { controller } = setup({
        relays: () => [RELAY_A, RELAY_B],
        attestMachine,
      });

      await controller.setEnabled(true);
      expect(attestMachine).toHaveBeenCalledTimes(2);
      expect(controller.snapshot().attested).toBe(false);

      attestMachine.mockResolvedValue(true);
      await controller.tryPendingAttestation();
      expect(attestMachine).toHaveBeenCalledTimes(3);
      expect(attestMachine).toHaveBeenLastCalledWith(
        expect.objectContaining({ relayUrls: [RELAY_B] }),
      );
      expect(controller.snapshot().attested).toBe(true);
    });

    it("sends no proof after an external host is turned off and a relay later connects", async () => {
      let relays: readonly string[] = [];
      const attestMachine = vi
        .fn<typeof attestRemoteMachineDiscovery>()
        .mockResolvedValue(true);
      const { controller, down } = setup({
        relays: () => relays,
        attestMachine,
        installKind: "external",
      });

      await controller.setEnabled(true);
      expect(attestMachine).not.toHaveBeenCalled();

      await controller.setEnabled(false);
      expect(down).toHaveBeenCalledOnce();
      expect(controller.snapshot().status?.running).toBe(true);

      relays = [RELAY_A];
      await controller.tryPendingAttestation();
      expect(attestMachine).not.toHaveBeenCalled();
      expect(controller.snapshot().attested).toBe(false);
    });

    it("sends no proof once the adopted machine is removed", async () => {
      let relays: readonly string[] = [];
      const attestMachine = vi
        .fn<typeof attestRemoteMachineDiscovery>()
        .mockResolvedValue(true);
      const { controller } = setup({ relays: () => relays, attestMachine });

      await controller.setEnabled(true);
      const machine = remoteMachinesSnapshot()[0];
      expect(machine).toBeDefined();
      removeRemoteMachine(machine?.id ?? "");

      relays = [RELAY_A];
      await controller.tryPendingAttestation();
      expect(attestMachine).not.toHaveBeenCalled();
    });

    it("sends no proof when turned off while the probe is still in flight", async () => {
      let releaseProbe!: () => void;
      const probeMachine = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseProbe = () =>
              resolve({
                machineId: "machine-local-1",
                machinePubkey: MACHINE_PUBKEY,
                platform: "linux",
                host: "m1",
                role: "admin",
                agents: [],
              });
          }),
      );
      const attestMachine = vi
        .fn<typeof attestRemoteMachineDiscovery>()
        .mockResolvedValue(true);
      const controller = createLocalBuzzHostController({
        isTauri: () => true,
        activeRelays: () => [RELAY_A, RELAY_B],
        status: vi.fn().mockResolvedValue(
          makeStatus({
            discovery: { enabled: true, relays: [], attested: false },
          }),
        ),
        up: vi.fn().mockResolvedValue(makeUp()),
        down: vi
          .fn()
          .mockResolvedValue({ installKind: "portable", stopped: true }),
        probeMachine,
        attestMachine,
        refreshMachine: vi.fn().mockResolvedValue(undefined),
      });

      const turningOn = controller.setEnabled(true);
      await vi.waitFor(() => expect(probeMachine).toHaveBeenCalledOnce());
      const turningOff = controller.setEnabled(false);
      releaseProbe();
      await Promise.all([turningOn, turningOff]);

      expect(attestMachine).not.toHaveBeenCalled();
      expect(controller.snapshot().attested).toBe(false);
    });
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

  it("refreshes the status when toggling Tailscale Serve fails, since Serve may be live", async () => {
    const status = vi.fn().mockResolvedValue(
      makeStatus({
        tailscaleServeActive: true,
        publicGuestUrl: "wss://m1.example.ts.net/_buzz-host",
      }),
    );
    const controller = createLocalBuzzHostController({
      isTauri: () => true,
      status,
      setTailscaleServe: vi
        .fn()
        .mockRejectedValue(new Error("Could not turn off Tailscale Serve")),
    });

    await controller.setTailscaleServe(false);
    expect(status).toHaveBeenCalledOnce();
    expect(controller.snapshot()).toMatchObject({
      tailscalePending: false,
      error: "Could not turn off Tailscale Serve",
    });
    expect(controller.snapshot().status?.tailscaleServeActive).toBe(true);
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

  it.each([
    [true, true, 1],
    [false, false, 0],
  ])(
    "with the program running %s, its plugin coming back leaves it on %s",
    async (running, enabled, starts) => {
      localStorage.setItem(LOCAL_BUZZ_HOST_ENABLED_KEY, "true");
      const up = vi.fn().mockResolvedValue(makeUp());
      const controller = createLocalBuzzHostController({
        isTauri: () => true,
        status: vi.fn().mockResolvedValue(makeStatus({ running })),
        up,
        probeMachine: vi.fn().mockResolvedValue({ role: "admin", agents: [] }),
        attestMachine: vi.fn().mockResolvedValue(true),
        refreshMachine: vi.fn().mockResolvedValue(undefined),
      });
      await controller.keepStopped();
      expect(controller.snapshot().enabled).toBe(enabled);
      await controller.ensureRunningIfEnabled();
      expect(up).toHaveBeenCalledTimes(starts);
    },
  );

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
