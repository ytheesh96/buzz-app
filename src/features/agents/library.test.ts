import { expect, it, vi } from "vitest";
import { createAgentLibrary, type AgentLibrary } from "./library";
import { combineInventory } from "./inventory";
import { ReadError } from "../relay/errors";
import {
  RECOVERY_DELAYS_MS,
  RECOVERY_NOTICE_DELAY_MS,
} from "../relay/recovery";
import { createRelaySession } from "../relay/session";
import { keypair, metadata, roster, signed } from "../relay/testing";
const library: AgentLibrary = {
  definitions: [
    { id: "brain", name: "Brain" },
    { id: "other", name: "Brain" },
  ],
  identities: [
    { pubkey: "a".repeat(64), name: "Brain", definitionId: "brain" },
    { pubkey: "b".repeat(64), name: "Brain", definitionId: "brain" },
    { pubkey: "c".repeat(64), name: "Custom" },
    { pubkey: "d".repeat(64), name: "Other setup", definitionId: "unselected" },
  ],
};
it("lazy fresh reads replace, fail visibly, retry, and fence late results", async () => {
  const read = vi.fn().mockResolvedValue(library);
  const owner = createAgentLibrary(read);
  expect(read).not.toHaveBeenCalled();
  await owner.queries.refresh();
  expect(owner.queries.snapshot().identities).toHaveLength(4);
  read.mockRejectedValueOnce(new Error("private error"));
  await owner.queries.refresh();
  expect(owner.queries.snapshot().status).toBe("error");
  expect(JSON.stringify(owner.queries.snapshot())).not.toContain(
    "private error",
  );
  await owner.queries.refresh();
  expect(owner.queries.snapshot().status).toBe("ready");
  let release!: (value: AgentLibrary) => void;
  read.mockImplementationOnce(
    () =>
      new Promise<AgentLibrary>((resolve) => {
        release = resolve;
      }),
  );
  const pending = owner.queries.refresh();
  expect(owner.queries.snapshot().identities).toEqual(library.identities);
  await Promise.resolve();
  owner.clear();
  release(library);
  await pending;
  expect(owner.queries.snapshot().status).toBe("idle");
  owner.dispose();
  expect(owner.queries.snapshot().identities).toEqual([]);
});
it.each([false, true])(
  "session establishment reuses inventory with a pending read=%s and refreshes after disconnect",
  async (pendingRead) => {
    vi.useFakeTimers();
    let live!: import("../relay/live").LiveCallbacks;
    let release!: (value: AgentLibrary) => void;
    const read = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<AgentLibrary>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue(library);
    const viewer = keypair(),
      relay = keypair();
    const events = [
      roster(relay, "channel", [viewer.pubkey]),
      metadata(relay, "channel", "Channel"),
    ];
    const owner = createRelaySession({
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      media: () => undefined,
      query: async (filters) =>
        events.filter((event) =>
          filters.some((filter) => filter.kinds?.includes(event.kind)),
        ),
      readAgentLibrary: read,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, prioritize() {}, retry() {}, dispose() {} };
      },
    });
    const stop = owner.session.agentLibrary.retain();
    try {
      const pending = owner.session.agentLibrary.refresh();
      await Promise.resolve();
      if (!pendingRead) {
        release(library);
        await pending;
      }
      live.state({ status: "connected", routes: [] });
      live.established();
      await vi.advanceTimersByTimeAsync(0);
      if (pendingRead) {
        release(library);
        await pending;
      }
      expect(read).toHaveBeenCalledTimes(1);
      expect(owner.session.agentLibrary.snapshot().status).toBe("ready");
      expect(owner.session.channels.list().channels).toHaveLength(1);
      // Signed channel access loss still removes the channel, not host-local names.
      live.receive([roster(relay, "channel", [], 1_700_000_001)]);
      expect(owner.session.channels.list().channels).toHaveLength(0);
      expect(owner.session.agentLibrary.snapshot().identities).toEqual(
        combineInventory(library, { definitions: [], identities: [] })
          .identities,
      );
      live.state({ status: "retrying", routes: [] });
      expect(owner.session.agentLibrary.snapshot().status).toBe("idle");
      live.state({ status: "connected", routes: [] });
      live.established();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
      expect(owner.session.agentLibrary.snapshot().status).toBe("ready");
      stop();
      live.state({ status: "retrying", routes: [] });
      live.state({ status: "connected", routes: [] });
      live.established();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      release(library);
      stop();
      owner.dispose();
      vi.useRealTimers();
    }
  },
);

it("establishment retries a failed retained read without turning idle inventory into demand", async () => {
  const read = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(library);
  const owner = createAgentLibrary(read);
  owner.reconnect();
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
  const stop = owner.queries.retain();
  await owner.queries.refresh();
  expect(owner.queries.snapshot().status).toBe("error");
  owner.reconnect();
  await owner.queries.refresh();
  expect(read).toHaveBeenCalledTimes(2);
  expect(owner.queries.snapshot().status).toBe("ready");
  stop();
  owner.dispose();
});

it("establishment rereads a retained partial result, and leaves a complete one", async () => {
  const partial = { ...library, error: "Relay inventory unavailable" };
  const read = vi
    .fn()
    .mockResolvedValueOnce(partial)
    .mockResolvedValue(library);
  const owner = createAgentLibrary(read);
  const stop = owner.queries.retain();
  await owner.queries.refresh();
  expect(owner.queries.snapshot()).toMatchObject({
    status: "ready",
    error: "Relay inventory unavailable",
  });
  owner.reconnect();
  await vi.waitFor(() => {
    const snap = owner.queries.snapshot();
    expect(snap.status).toBe("ready");
    expect(snap.error).toBeUndefined();
  });
  expect(read).toHaveBeenCalledTimes(2);
  owner.reconnect();
  expect(owner.queries.snapshot().status).toBe("ready");
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  owner.dispose();
});

it("establishment reuses a read in flight and rereads once if it ends partial", async () => {
  let finish!: (value: AgentLibrary) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<AgentLibrary>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(library);
  const owner = createAgentLibrary(read);
  const stop = owner.queries.retain();
  const early = owner.queries.refresh();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  owner.reconnect();
  // The early read ends partial after establishment; it must not stick.
  const partial = { ...library, error: "Relay inventory unavailable" };
  finish(partial);
  await early;
  await vi.waitFor(() => {
    const { status, error } = owner.queries.snapshot();
    expect([status, error]).toEqual(["ready", undefined]);
  });
  expect(read).toHaveBeenCalledTimes(2);
  owner.reconnect();
  expect(owner.queries.snapshot().status).toBe("ready");
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  owner.dispose();
});

it("a read joined at establishment does not reread after a disconnect clears it", async () => {
  let finish!: (value: AgentLibrary) => void;
  let finishLater!: (value: AgentLibrary) => void;
  const partial = { ...library, error: "Relay inventory unavailable" };
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<AgentLibrary>((resolve) => {
          finish = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<AgentLibrary>((resolve) => {
          finishLater = resolve;
        }),
    )
    .mockResolvedValue(library);
  const owner = createAgentLibrary(read);
  const stop = owner.queries.retain();
  void owner.queries.refresh();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  owner.reconnect();
  // A disconnect clears it; a new read starts before the next connection.
  owner.clear();
  finish(library);
  const later = owner.queries.refresh();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  finishLater(partial);
  await later;
  await Promise.resolve();
  expect(owner.queries.snapshot()).toMatchObject({ status: "ready" });
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  owner.dispose();
});

it("every library snapshot carries definition art to identities without their own", async () => {
  const owner = createAgentLibrary(async () => ({
    definitions: [{ id: "local:brain", name: "Brain", avatar: "art" }],
    identities: [
      { pubkey: "a".repeat(64), name: "One", definitionId: "local:brain" },
      {
        pubkey: "b".repeat(64),
        name: "Two",
        definitionId: "local:brain",
        avatar: "own",
      },
      { pubkey: "c".repeat(64), name: "Custom" },
    ],
  }));
  await owner.queries.refresh();
  expect(owner.queries.snapshot().identities.map((row) => row.avatar)).toEqual([
    "art",
    "own",
    undefined,
  ]);
});

it("a fresh refresh supersedes a read in flight, and its waiters wait for the new one", async () => {
  const reads: ((rows: string[]) => void)[] = [];
  const library = createAgentLibrary(
    (signal) =>
      new Promise((resolve) => {
        reads.push((rows) => {
          if (!signal.aborted)
            resolve({
              definitions: [],
              identities: rows.map((pubkey) => ({ pubkey, name: pubkey })),
            });
          else resolve({ definitions: [], identities: [] });
        });
      }),
  );
  let joinedDone = false;
  const joined = library.queries.refresh().then(() => {
    joinedDone = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  const fresh = library.queries.refresh({ fresh: true });
  await Promise.resolve();
  await Promise.resolve();
  // The stale read settles first; it publishes nothing and its waiter waits.
  reads[0]?.(["stale"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(joinedDone).toBe(false);
  expect(library.queries.snapshot().status).toBe("loading");
  reads[1]?.(["current"]);
  await Promise.all([joined, fresh]);
  expect(library.queries.snapshot()).toMatchObject({
    status: "ready",
    identities: [{ pubkey: "current" }],
  });
});

it("session recovery retries transient failures only for recovery demand, one background read per tick, and stops on release", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const viewer = keypair();
  const relayKey = keypair();
  const localRow = { pubkey: "a".repeat(64), name: "Local" };
  const relayRow = signed(viewer, {
    kind: 30177,
    tags: [["d", "b".repeat(64)]],
    content: JSON.stringify({ name: "Remote" }),
  });
  let mode: "transient" | "permanent" | "ready" = "transient";
  let relayAttempts = 0;
  const relayPriorities: (string | undefined)[] = [];
  let releaseRelay: (() => void) | undefined;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relayKey.pubkey,
    media: () => undefined,
    readAgentLibrary: async () => ({
      definitions: [],
      identities: [localRow],
    }),
    query: async (filters, _signal, _requestId, priority) => {
      if (!filters[0]?.kinds?.includes(30177)) return [];
      // Read without authors: agents other members share (fork).
      if (!filters[0].authors) return [];
      relayAttempts++;
      relayPriorities.push(priority);
      if (releaseRelay) {
        await new Promise<void>((resolve) => {
          const prev = releaseRelay;
          releaseRelay = () => {
            prev?.();
            resolve();
          };
        });
      }
      if (mode === "transient")
        throw new ReadError("unavailable", "Relay read failed (502)", 502);
      if (mode === "permanent")
        throw new ReadError("denied", "Relay read failed (403)", 403);
      return [relayRow];
    },
  });
  try {
    // Plain retain() (naming plugin, sidebar Bestie) does not trigger recovery.
    const plainRelease = owner.session.agentLibrary.retain({ refresh: false });
    const initial = owner.session.agentLibrary.refresh();
    await vi.advanceTimersByTimeAsync(15_000);
    await initial;
    expect(owner.session.agentChoices.snapshot()).toMatchObject({
      status: "ready",
      complete: false,
      transient: true,
      identities: [expect.objectContaining({ pubkey: localRow.pubkey })],
    });
    expect(owner.session.recovery?.snapshot().recovering).toBe(false);
    const afterInitial = relayAttempts;
    await vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS * 2);
    expect(relayAttempts).toBe(afterInitial);

    // An open chooser holding recovery demand activates recovery with one read per tick.
    const chooserRelease = owner.session.agentChoices.retain({
      recovery: true,
    });
    expect(owner.session.recovery?.snapshot().recovering).toBe(true);
    await vi.advanceTimersByTimeAsync(RECOVERY_DELAYS_MS[0] ?? 1_000);
    // Single background attempt (not 4 nested retryRead attempts).
    expect(relayAttempts).toBe(afterInitial + 1);
    expect(relayPriorities.at(-1)).toBe("background");

    // Next recovery retry runs while keeping localRow visible and complete=false.
    const attemptsBeforeRetry = relayAttempts;
    let hold!: () => void;
    releaseRelay = () => {
      hold?.();
    };
    const waiting = new Promise<void>((resolve) => {
      hold = resolve;
    });
    mode = "ready";
    const nextDelay =
      RECOVERY_DELAYS_MS[owner.session.recovery?.snapshot().attempt ?? 1] ??
      2_000;
    await vi.advanceTimersByTimeAsync(nextDelay);
    expect(relayAttempts).toBe(attemptsBeforeRetry + 1);
    expect(relayPriorities.at(-1)).toBe("background");
    expect(owner.session.agentLibrary.snapshot().revalidating).toBe(true);
    expect(owner.session.agentChoices.snapshot()).toMatchObject({
      status: "ready",
      complete: false,
      pending: false,
      identities: [expect.objectContaining({ pubkey: localRow.pubkey })],
    });
    // Another recovery tick joins the in-flight recovery read.
    const joinedRecovery = owner.session.agentLibrary.refresh({
      recovery: true,
    });
    expect(relayAttempts).toBe(attemptsBeforeRetry + 1);

    // A normal foreground refresh supersedes the single-attempt recovery read,
    // and a subsequent recovery call joins the foreground read instead.
    let releaseForeground!: () => void;
    const foregroundWait = new Promise<void>((resolve) => {
      releaseForeground = resolve;
    });
    const prevRelease = releaseRelay;
    releaseRelay = () => {
      releaseForeground();
    };
    const foreground = owner.session.agentLibrary.refresh();
    await Promise.resolve();
    await Promise.resolve();
    expect(relayAttempts).toBe(attemptsBeforeRetry + 2);
    expect(relayPriorities.at(-1)).toBe("foreground");
    const joinedForeground = owner.session.agentLibrary.refresh({
      recovery: true,
    });
    expect(relayAttempts).toBe(attemptsBeforeRetry + 2);

    // Finish the superseded read (aborted) and the foreground replacement.
    prevRelease();
    const finishForeground = releaseRelay;
    releaseRelay = undefined;
    finishForeground();
    await Promise.all([
      waiting,
      foregroundWait,
      joinedRecovery,
      foreground,
      joinedForeground,
    ]);
    const recovered = owner.session.agentChoices.snapshot();
    expect(recovered).toMatchObject({
      status: "ready",
      complete: true,
    });
    expect(recovered.error).toBeUndefined();
    expect(recovered.transient).toBeUndefined();
    expect(
      owner.session.agentChoices.snapshot().identities.map((a) => a.pubkey),
    ).toEqual([relayRow.tags[0]?.[1], localRow.pubkey]);
    expect(owner.session.recovery?.snapshot().recovering).toBe(false);

    // Releasing chooser demand stops transient retries even while plain retain stays held.
    mode = "transient";
    const failing = owner.session.agentLibrary.refresh();
    while (!owner.session.recovery?.snapshot().recovering)
      await vi.advanceTimersByTimeAsync(500);
    await failing;
    expect(owner.session.recovery?.snapshot().recovering).toBe(true);
    const beforeRelease = relayAttempts;
    chooserRelease();
    await Promise.resolve();
    expect(owner.session.recovery?.snapshot().recovering).toBe(false);
    await vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS * 2);
    expect(relayAttempts).toBe(beforeRelease);
    plainRelease();
  } finally {
    warn.mockRestore();
    owner.dispose();
    vi.useRealTimers();
  }
});
