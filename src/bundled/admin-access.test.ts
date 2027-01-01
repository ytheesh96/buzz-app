import { expect, it, vi } from "vitest";
import type {
  CommunityReader,
  ClientSnapshot,
} from "../features/communities/service";
import type { RelayData, RelaySnapshot } from "../features/relay/service";
import type {
  RelayStaffBackend,
  ProbeDto,
  StaffOutcome,
  StaffRequest,
} from "../features/relay-staff/contract";
import { createAdminAccess } from "./admin-access";

const viewer = "a".repeat(64);
const authority = "f".repeat(64);
const origin = "https://primary.example";
const probe: ProbeDto = {
  status: "ok",
  authMode: "nip98",
  role: "moderator",
  source: "db",
  canAct: true,
  canStaff: false,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup(available = true) {
  const roster = (role: string) => [
    {
      id: "e".repeat(64),
      pubkey: authority,
      kind: 13534,
      created_at: 1,
      content: "",
      sig: "",
      tags: [["member", viewer, role]],
    },
  ];
  const rosterGate = deferred<ReturnType<typeof roster>>();
  const read = vi.fn(() => rosterGate.promise);
  // Retry confirms with the writer's answer.
  const readRoster = vi.fn(
    (_filters: unknown, _options: unknown) => rosterGate.promise,
  );
  /** An older relay has no staff role answer. */
  const staffRole = vi.fn(async (): Promise<unknown[]> => []);
  const readRemote = (filters: { kinds: number[] }[], options: unknown) =>
    filters[0]?.kinds[0] === 39012 ? staffRole() : readRoster(filters, options);
  let connection = {
    status: "ready",
    generation: 1,
    scope: `${origin}:${viewer}`,
    viewer,
    session: {
      relayAuthor: authority,
      read,
      readRemote,
      subscribeLive: () => () => {},
    },
  } as unknown as RelaySnapshot;
  let client = { status: "ready", selected: origin, viewer } as ClientSnapshot;
  const relayListeners = new Set<() => void>();
  const clientListeners = new Set<() => void>();
  const relay = {
    snapshot: () => connection,
    subscribe: (f: () => void) => {
      relayListeners.add(f);
      return () => relayListeners.delete(f);
    },
    retry: vi.fn(),
    tryAgain: vi.fn(),
  } as unknown as RelayData;
  const reader: CommunityReader = {
    retained: () => undefined,
    snapshot: () => client,
    subscribe: (f) => {
      clientListeners.add(f);
      return () => clientListeners.delete(f);
    },
  };
  const probeGate = deferred<StaffOutcome<unknown>>();
  const request = vi.fn(
    (_context: { signer: string }, _request: StaffRequest) => probeGate.promise,
  );
  const discover = vi.fn(
    async (): Promise<string | null> => "https://admin.example",
  );
  const access = createAdminAccess(relay, reader, {
    available,
    discover,
    request,
  } as unknown as RelayStaffBackend);
  return {
    access,
    read,
    readRemote: readRoster,
    staffRole,
    request,
    discover,
    roster,
    rosterGate,
    probeGate,
    relay,
    switchClient(next: Partial<ClientSnapshot>) {
      client = { ...client, ...next };
      for (const f of clientListeners) f();
    },
    switchRelay(next: Partial<RelaySnapshot>) {
      connection = { ...connection, ...next } as RelaySnapshot;
      for (const f of relayListeners) f();
    },
  };
}

it("checks disabled plugins and shares one check with active navigation", async () => {
  const f = setup();
  const release = f.access.ensure();
  const navRelease = f.access.membership.ensure();
  const staffRelease = f.access.staff.ensure();
  expect(f.access.status("buzz.moderation")).toBe("checking");
  expect(f.access.status("buzz.relay-staff")).toBe("checking");
  f.rosterGate.resolve(f.roster("admin"));
  f.probeGate.resolve({ ok: true, value: probe });
  await vi.waitFor(() =>
    expect(f.access.status("buzz.moderation")).toBe("allowed"),
  );
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("allowed"),
  );
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.request).toHaveBeenCalledTimes(1);
  navRelease();
  staffRelease(); // Disabling contributions cannot destroy catalog access.
  expect(f.access.status("buzz.moderation")).toBe("allowed");
  expect(f.access.status("buzz.relay-staff")).toBe("allowed");
  release();
  f.access.dispose();
});

it("keeps roster failures distinct from denial and recovers on retry", async () => {
  const f = setup();
  const release = f.access.ensure();
  f.rosterGate.reject(new Error("offline"));
  await vi.waitFor(() =>
    expect(f.access.status("buzz.moderation")).toBe("error"),
  );
  const retry = deferred<ReturnType<typeof f.roster>>();
  f.readRemote.mockReturnValueOnce(retry.promise);
  f.access.retry("buzz.moderation");
  expect(f.access.status("buzz.moderation")).toBe("checking");
  expect(f.readRemote).toHaveBeenCalledWith(
    [{ kinds: [13534], authors: [authority], limit: 1, consistency: "strong" }],
    expect.anything(),
  );
  retry.resolve(f.roster("member"));
  await vi.waitFor(() =>
    expect(f.access.status("buzz.moderation")).toBe("denied"),
  );
  release();
  f.access.dispose();
});

it("drops old roster answers on community/identity changes and blocks the handoff gap", async () => {
  const f = setup();
  const release = f.access.ensure();
  f.rosterGate.resolve(f.roster("owner"));
  await vi.waitFor(() =>
    expect(f.access.status("buzz.moderation")).toBe("allowed"),
  );
  f.switchClient({ selected: "https://other.example", viewer: "b".repeat(64) });
  expect(f.access.status("buzz.moderation")).toBe("checking");
  const next = deferred<ReturnType<typeof f.roster>>();
  f.read.mockReturnValueOnce(next.promise);
  f.switchRelay({
    generation: 2,
    scope: `https://other.example:${"b".repeat(64)}`,
    viewer: "b".repeat(64),
  });
  expect(f.access.status("buzz.moderation")).toBe("checking");
  next.resolve(f.roster("owner")); // Old viewer is owner; new viewer is not.
  await vi.waitFor(() =>
    expect(f.access.status("buzz.moderation")).toBe("denied"),
  );
  f.switchClient({ selected: null });
  expect(f.access.status("buzz.moderation")).toBe("no-community");
  expect(f.access.status("buzz.relay-staff")).toBe("no-community");
  release();
  f.access.dispose();
});

it("rechecks remembered staff access without enabling while the probe is held", async () => {
  const f = setup();
  let release = f.access.ensure();
  f.probeGate.resolve({ ok: true, value: probe });
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("allowed"),
  );
  release();
  const next = deferred<{ ok: true; value: ProbeDto }>();
  f.request.mockReturnValueOnce(next.promise);
  release = f.access.ensure();
  expect(f.access.status("buzz.relay-staff")).toBe("checking");
  await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(2));
  expect(f.access.status("buzz.relay-staff")).toBe("checking");
  next.resolve({ ok: true, value: probe });
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("allowed"),
  );
  release();
  f.access.dispose();
});

it("does not publish or probe after disposal during discovery", async () => {
  const f = setup();
  const discovery = deferred<string>();
  f.discover.mockReturnValueOnce(discovery.promise);
  const listener = vi.fn();
  f.access.subscribe(listener);
  f.access.ensure();
  f.access.dispose();
  const calls = listener.mock.calls.length;
  discovery.resolve("https://admin.example");
  f.rosterGate.resolve(f.roster("owner"));
  await discovery.promise;
  await f.rosterGate.promise;
  await Promise.resolve();
  expect(f.request).not.toHaveBeenCalled();
  expect(listener).toHaveBeenCalledTimes(calls);
});

it("distinguishes missing native support from a staff permission denial", () => {
  const f = setup(false);
  const release = f.access.ensure();
  expect(f.access.status("buzz.relay-staff")).toBe("unavailable");
  expect(f.request).not.toHaveBeenCalled();
  release();
  f.access.dispose();
});

it("recovers a failed staff discovery through the same shared owner", async () => {
  const f = setup();
  f.discover.mockRejectedValueOnce(new Error("offline"));
  const release = f.access.ensure();
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("error"),
  );
  f.access.retry("buzz.relay-staff");
  expect(f.access.status("buzz.relay-staff")).toBe("checking");
  f.probeGate.resolve({ ok: true, value: probe });
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("allowed"),
  );
  release();
  f.access.dispose();
});

it("ignores a roster response from the community that was left", async () => {
  const f = setup();
  const release = f.access.ensure();
  const next = deferred<ReturnType<typeof f.roster>>();
  f.read.mockReturnValueOnce(next.promise);
  f.switchClient({ selected: "https://other.example" });
  f.switchRelay({ generation: 2, scope: `https://other.example:${viewer}` });
  next.resolve(f.roster("member"));
  await vi.waitFor(() =>
    expect(f.access.status("buzz.moderation")).toBe("denied"),
  );
  f.rosterGate.resolve(f.roster("owner"));
  await f.rosterGate.promise;
  await Promise.resolve();
  expect(f.access.status("buzz.moderation")).toBe("denied");
  release();
  f.access.dispose();
});

it.each([
  [403, "rejected", "denied"],
  [403, "intercepted", "error"],
  [404, "rejected", "unavailable"],
] as const)(
  "maps staff response %s/%s to %s",
  async (status, category, expected) => {
    const f = setup();
    const release = f.access.ensure();
    f.probeGate.resolve({
      ok: false,
      failure: {
        status,
        category,
        bodyComplete: true,
        bodyEmpty: true,
        authLost: status === 403,
        notSent: false,
        code: null,
        message: "Failed",
      },
    });
    await vi.waitFor(() =>
      expect(f.access.status("buzz.relay-staff")).toBe(expected),
    );
    release();
    f.access.dispose();
  },
);

it("retries the connection when roster access cannot be read offline", () => {
  const f = setup();
  f.switchRelay({ status: "disconnected" });
  expect(f.access.status("buzz.moderation")).toBe("error");
  f.access.retry("buzz.moderation");
  // A person asked: the sign-in server is asked again too.
  expect(f.relay.tryAgain).toHaveBeenCalledTimes(1);
  expect(f.relay.retry).not.toHaveBeenCalled();
  f.access.dispose();
});

it("treats an unpublished member list as unavailable rather than a retryable failure", async () => {
  const f = setup();
  const release = f.access.ensure();
  f.rosterGate.resolve([]);
  await vi.waitFor(() =>
    expect(f.access.status("buzz.moderation")).toBe("unavailable"),
  );
  expect(f.access.membership.snapshot().error).toBeFalsy();
  release();
  f.access.dispose();
});

const staffAnswer = (content: object, over = {}) => ({
  id: "d".repeat(64),
  pubkey: authority,
  kind: 39012,
  created_at: 1,
  content: JSON.stringify(content),
  sig: "",
  tags: [
    ["d", viewer],
    ["p", viewer],
  ],
  ...over,
});

const staffRole = (role: string | null, over = {}) =>
  staffAnswer({ role }, over);

const staffRead = { route: "listReports", query: { limit: 1 } };
const readable: StaffOutcome<unknown> = { ok: true, value: [] };
const refusal = (failure: object) =>
  ({ ok: false, failure }) as StaffOutcome<unknown>;

it("takes each answer from the relay, on every opening, and asks the admin host only when it may read there", async () => {
  const f = setup();
  const { staff } = f.access;
  f.probeGate.resolve(readable);
  for (const [answer, status, operator, requests] of [
    [{ role: null }, "denied", false, []],
    [{ role: "moderator" }, "allowed", false, [staffRead]],
    [{ role: "operator" }, "allowed", true, [staffRead]],
    [{ role: null, open_reads: true }, "allowed", false, [staffRead]],
    [{ role: null, open_reads: "true" }, "denied", false, []],
  ] as const) {
    f.request.mockClear();
    f.staffRole.mockResolvedValue([staffAnswer(answer)]);
    const close = staff.ensure();
    await vi.waitFor(() =>
      expect([
        f.access.status("buzz.relay-staff"),
        staff.operatorVisible(),
      ]).toEqual([status, operator]),
    );
    expect(f.request.mock.calls.map(([, request]) => request)).toEqual(
      requests,
    );
    close();
  }
  f.access.dispose();
});

it.each([
  ["can't be reached", { category: "network", status: null }, "error"],
  [
    "is behind a sign-in page",
    { category: "intercepted", status: 403, authLost: true },
    "error",
  ],
  [
    "refuses the key",
    { category: "forbidden", status: 403, authLost: true },
    "denied",
  ],
] as const)(
  "shows an operator no entries when the admin host %s",
  async (_name, failure, status) => {
    const f = setup();
    f.staffRole.mockResolvedValue([staffRole("operator")]);
    f.probeGate.resolve(refusal(failure));
    f.access.staff.ensure();
    await vi.waitFor(() =>
      expect(f.access.status("buzz.relay-staff")).toBe(status),
    );
    expect(f.access.staff.visible()).not.toBe(true);
    expect(f.access.staff.operatorVisible()).not.toBe(true);
    f.access.dispose();
  },
);

it("hides the read-only entries too when the admin host can't be reached", async () => {
  const f = setup();
  f.staffRole.mockResolvedValue([
    staffAnswer({ role: null, open_reads: true }),
  ]);
  f.probeGate.resolve(refusal({ category: "network", status: null }));
  f.access.staff.ensure();
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("error"),
  );
  expect(f.access.staff.visible()).not.toBe(true);
  f.access.dispose();
});

it.each([
  ["answer is empty", async () => []],
  ["answer fails", async () => Promise.reject(new Error("503"))],
  [
    "answer is signed by someone else",
    async () => [staffRole(null, { pubkey: viewer })],
  ],
  [
    "answer is about someone else",
    async () => [
      staffRole(null, {
        tags: [
          ["d", authority],
          ["p", viewer],
        ],
      }),
    ],
  ],
  [
    "answer names two people",
    async () => [
      staffRole(null, {
        tags: [
          ["d", viewer],
          ["p", viewer],
          ["p", authority],
        ],
      }),
    ],
  ],
  ["answers disagree", async () => [staffRole(null), staffRole("moderator")]],
  ["answer names an unknown role", async () => [staffRole("auditor")]],
  ["answer names no role", async () => [staffAnswer({})]],
])(
  "lets the admin host's probe decide when the relay's %s",
  async (_name, answer) => {
    const f = setup();
    f.staffRole.mockImplementation(answer);
    f.probeGate.resolve({ ok: true, value: probe });
    f.access.staff.ensure();
    await vi.waitFor(() =>
      expect(f.access.status("buzz.relay-staff")).toBe("allowed"),
    );
    expect(f.request.mock.calls.map(([, request]) => request)).toEqual([
      { route: "probe" },
    ]);
    f.access.dispose();
  },
);

it("sends nothing for an identity left during the check, and checks it again on return", async () => {
  const f = setup();
  const signers = () => f.request.mock.calls.map(([context]) => context.signer);
  const answer = deferred<unknown[]>();
  f.staffRole.mockReturnValueOnce(answer.promise);
  f.access.staff.ensure();
  await vi.waitFor(() => expect(f.staffRole).toHaveBeenCalledTimes(1));

  f.switchClient({ viewer: authority });
  answer.reject(new DOMException("Stale relay read", "AbortError"));
  await new Promise((resolve) => setTimeout(resolve));
  expect(signers()).toEqual([authority]);

  f.staffRole.mockResolvedValue([staffRole(null)]);
  f.switchClient({ viewer });
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("denied"),
  );
  expect(signers()).toEqual([authority]);
  f.access.dispose();
});

const other = "https://other.example";
/** Selects a community that advertises the same admin host. */
const select = (f: ReturnType<typeof setup>, community: string) => {
  f.switchRelay({ scope: `${community}:${viewer}` });
  f.switchClient({ selected: community });
};

it.each([
  ["moderator", "allowed"],
  [null, "denied"],
])(
  "keeps role %s after a brief visit to another community on the same admin host",
  async (role, expected) => {
    const f = setup();
    const settled = () =>
      vi.waitFor(() =>
        expect(f.access.status("buzz.relay-staff")).toBe(expected),
      );
    f.probeGate.resolve(readable);
    f.staffRole.mockResolvedValue([staffRole(role)]);
    f.access.staff.ensure();
    await settled();

    const interrupted = deferred<unknown[]>();
    f.staffRole.mockReturnValueOnce(interrupted.promise);
    select(f, other);
    await vi.waitFor(() => expect(f.staffRole).toHaveBeenCalledTimes(2));
    select(f, origin);
    interrupted.reject(new DOMException("Stale relay read", "AbortError"));
    await settled();
    expect(f.staffRole).toHaveBeenCalledTimes(3);
    f.access.dispose();
  },
);

it.each([
  ["on the same admin host", "https://admin.example", "denied"],
  ["without an admin host", null, "unavailable"],
])(
  "drops a role revoked during a visit to a community %s",
  async (_name, adminHost, visited) => {
    const f = setup();
    const { staff } = f.access;
    const settled = (status: string) =>
      vi.waitFor(() =>
        expect(f.access.status("buzz.relay-staff")).toBe(status),
      );
    f.probeGate.resolve(readable);
    f.staffRole.mockResolvedValue([staffRole("operator")]);
    staff.ensure();
    await settled("allowed");

    f.staffRole.mockResolvedValue([staffRole(null)]);
    f.discover.mockResolvedValueOnce(adminHost);
    select(f, other);
    await settled(visited);
    select(f, origin);
    await settled("denied");
    expect(staff.visible()).toBe(false);
    f.access.dispose();
  },
);

it("finishes a check interrupted by a visit to a community without an admin host", async () => {
  const f = setup();
  const interrupted = deferred<unknown[]>();
  f.probeGate.resolve(readable);
  f.staffRole.mockReturnValueOnce(interrupted.promise);
  f.access.staff.ensure();
  await vi.waitFor(() => expect(f.staffRole).toHaveBeenCalledOnce());

  f.discover.mockResolvedValueOnce(null);
  select(f, other);
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("unavailable"),
  );
  interrupted.reject(new DOMException("Stale relay read", "AbortError"));
  await new Promise((resolve) => setTimeout(resolve));

  f.staffRole.mockResolvedValue([staffRole("moderator")]);
  select(f, origin);
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("allowed"),
  );
  f.access.dispose();
});

it.each(["before", "after"])(
  "never takes one community's word for another on the same admin host, answered %s the return",
  async (answered) => {
    const f = setup();
    const { staff } = f.access;
    const shown = () => [
      f.access.status("buzz.relay-staff"),
      staff.visible(),
      staff.operatorVisible(),
    ];
    const denied = ["denied", false, false];
    f.probeGate.resolve(readable);
    f.staffRole.mockResolvedValue([staffRole(null)]);
    staff.ensure();
    await vi.waitFor(() => expect(shown()).toEqual(denied));

    const answer = deferred<unknown[]>();
    f.staffRole.mockReturnValueOnce(answer.promise);
    select(f, other);
    await vi.waitFor(() => expect(f.staffRole).toHaveBeenCalledTimes(2));
    if (answered === "before") {
      answer.resolve([staffRole("operator")]);
      await vi.waitFor(() => expect(shown()).toEqual(["allowed", true, true]));
    }
    select(f, origin);
    answer.resolve([staffRole("operator")]);
    await new Promise((resolve) => setTimeout(resolve));
    expect(shown()).toEqual(denied);
    f.access.dispose();
  },
);

it("probes again after Settings closed during a check that was left", async () => {
  const f = setup();
  const { staff } = f.access;
  f.probeGate.resolve({ ok: true, value: probe });
  const interrupted = deferred<unknown[]>();
  f.staffRole.mockReturnValueOnce(interrupted.promise);
  const close = staff.ensure();
  await vi.waitFor(() => expect(f.staffRole).toHaveBeenCalledOnce());
  const context = staff.context();
  if (!context) throw new Error("no staff context");
  close();

  select(f, other);
  interrupted.reject(new DOMException("Stale relay read", "AbortError"));
  await vi.waitFor(() => expect(staff.access(context)).toBeNull());
  select(f, origin);
  await vi.waitFor(() => expect(staff.context()).toEqual(context));
  await staff.probe(context);
  expect(staff.access(context)?.state).toBe("authorized");
  f.access.dispose();
});

it("sends nothing for a check that a newer one replaced, or that outlived the app session", async () => {
  const f = setup();
  const outdated = deferred<unknown[]>();
  f.staffRole.mockReturnValueOnce(outdated.promise);
  const close = f.access.staff.ensure();
  await vi.waitFor(() => expect(f.staffRole).toHaveBeenCalledTimes(1));
  close();
  f.staffRole.mockResolvedValueOnce([staffRole(null)]);
  f.access.staff.ensure();
  await vi.waitFor(() =>
    expect(f.access.status("buzz.relay-staff")).toBe("denied"),
  );
  outdated.reject(new Error("closed"));

  const last = deferred<unknown[]>();
  f.staffRole.mockReturnValueOnce(last.promise);
  f.access.staff.retry();
  await vi.waitFor(() => expect(f.staffRole).toHaveBeenCalledTimes(3));
  f.access.dispose();
  last.reject(new Error("closed"));
  await new Promise((resolve) => setTimeout(resolve));
  expect(f.request).not.toHaveBeenCalled();
});
