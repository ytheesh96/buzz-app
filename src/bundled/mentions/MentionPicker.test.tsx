// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localAgentsFixture } from "../../features/agents/local-testing";
import { ReadError } from "../../features/relay/errors";
import {
  RECOVERY_DELAYS_MS,
  RECOVERY_NOTICE_DELAY_MS,
} from "../../features/relay/recovery";
import { createRelaySession } from "../../features/relay/session";
import {
  keypair,
  metadata,
  profile,
  roster,
  signed,
} from "../../features/relay/testing";
import { MentionCompletion } from "./MentionCompletion";
import { MentionPicker } from "./MentionPicker";

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

const CHANNEL = "11111111-1111-4111-8111-111111111111";

function createPickerSession({
  onInventory,
  onCatalog,
  readAgentLibrary,
  native,
  onDirectory,
  onArchives,
  onProfiles,
  onRoster,
}: {
  onInventory?: () => Promise<
    import("../../features/relay/events").RelayEvent[]
  >;
  onCatalog?: () => Promise<import("../../features/relay/events").RelayEvent[]>;
  readAgentLibrary?: () => Promise<
    import("../../features/agents/library").AgentLibrary
  >;
  native?: ReturnType<typeof localAgentsFixture>;
  onDirectory?: () => Promise<
    import("../../features/relay/events").RelayEvent[]
  >;
  onArchives?: () => Promise<
    import("../../features/relay/events").RelayEvent[]
  >;
  onProfiles?: (
    priority?: string,
  ) => Promise<import("../../features/relay/events").RelayEvent[]>;
  onRoster?: () => Promise<import("../../features/relay/events").RelayEvent[]>;
} = {}) {
  const viewer = keypair();
  const relay = keypair();
  const member = keypair();
  const channelEvents = [
    roster(relay, CHANNEL, [viewer.pubkey, member.pubkey]),
    metadata(relay, CHANNEL, "General"),
  ];
  const memberProfile = profile(member, { name: "Fixture Reader" });
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      ...(onArchives ? { archiveAuthority: relay.pubkey } : {}),
      scope: "https://relay.example.test",
      media: () => undefined,
      ...(readAgentLibrary ? { readAgentLibrary } : {}),
      channelKit: {
        prepare: async (record) => JSON.stringify(record),
        decode: async (events) =>
          events.map((event) => ({
            eventId: event.id,
            record: JSON.parse(event.content),
          })),
      },
      async query(filters, _signal, _requestId, priority) {
        const kinds = filters[0]?.kinds ?? [];
        // Read without authors: agents other members share (fork).
        if (kinds.includes(30177) && !filters[0]?.authors) return [];
        if (kinds.includes(30177) && onInventory) return onInventory();
        if (kinds.includes(30078) && onCatalog) return onCatalog();
        if (kinds.includes(39002) || kinds.includes(39000)) {
          if (onRoster) return onRoster();
          return channelEvents.filter((event) => kinds.includes(event.kind));
        }
        if (kinds.includes(0)) {
          if (filters[0]?.authors?.length && onProfiles)
            return onProfiles(priority);
          if (!filters[0]?.authors?.length && onDirectory) return onDirectory();
          return [memberProfile];
        }
        if (kinds.includes(13535) && onArchives) return onArchives();
        return [];
      },
    },
    native ? { agentChoices: native } : undefined,
  );
  return { owner, viewer, relay, member };
}

it("retries a temporary agent-list failure quietly, keeps listed agents selectable, and clears without a click", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const localAgentKey = "a".repeat(64);
  const relayAgentKey = "b".repeat(64);
  let failRelay = true;
  const native = localAgentsFixture([]);
  const { owner, viewer } = createPickerSession({
    native,
    onInventory: async () => {
      if (failRelay)
        throw new ReadError("unavailable", "Relay read failed (502)", 502);
      return [
        signed(viewer, {
          kind: 30177,
          tags: [["d", relayAgentKey]],
          content: JSON.stringify({ name: "Relay Agent" }),
        }),
      ];
    },
  });
  native.set({
    status: "ready",
    agents: [
      {
        pubkey: localAgentKey,
        name: "Peon",
        relayUrl: "https://relay.example.test",
        owner: viewer.pubkey,
      },
    ],
  });
  const select = vi.fn(() => true);
  const user = userEvent.setup({
    advanceTimers: (ms) => vi.advanceTimersByTime(ms),
  });
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        inviteAgents
        select={select}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    // Exhaust inventoryReader's initial quiet retryRead so recovery owns it.
    while (!owner.session.recovery?.snapshot().recovering)
      await act(() => vi.advanceTimersByTimeAsync(500));

    // Inline spinner (role="status"), not a warning alert yet.
    const retry = await screen.findByRole("button", {
      name: "Retry agent list",
    });
    const status = retry.closest("[role='status']");
    expect(status).toBeInTheDocument();
    expect(retry.closest("[role='alert']")).toBeNull();
    expect(status).toHaveTextContent(
      "Reconnecting. Agents load when the connection is back.",
    );
    // Already-listed native agent stays visible and selectable during retry.
    expect(screen.getByRole("button", { name: /Peon/ })).toBeEnabled();

    // Closing the picker stops retries even while a non-chooser retains the library.
    const backgroundRetain = owner.session.agentLibrary.retain({
      refresh: false,
    });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(owner.session.recovery?.snapshot().recovering).toBe(false),
    );
    // Reopening the picker resumes automatic recovery.
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    expect(owner.session.recovery?.snapshot().recovering).toBe(true);

    // Relay recovers: automatic retry clears the indicator with no click.
    failRelay = false;
    const nextDelay =
      RECOVERY_DELAYS_MS[owner.session.recovery?.snapshot().attempt ?? 0] ??
      1_000;
    await act(() => vi.advanceTimersByTimeAsync(nextDelay));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry agent list" }),
      ).toBeNull(),
    );
    expect(
      await screen.findByRole("button", { name: /Relay Agent/ }),
    ).toBeEnabled();
    backgroundRetain();
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("shows the warning icon after 30 seconds and manual Retry recovers by keyboard with focus restored", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const relayAgentKey = "c".repeat(64);
  let failRelay = true;
  const { owner, viewer } = createPickerSession({
    onInventory: async () => {
      if (failRelay)
        throw new ReadError("unavailable", "Relay read failed (503)", 503);
      return [
        signed(viewer, {
          kind: 30177,
          tags: [["d", relayAgentKey]],
          content: JSON.stringify({ name: "Recovered Agent" }),
        }),
      ];
    },
  });
  const user = userEvent.setup({
    advanceTimers: (ms) => vi.advanceTimersByTime(ms),
  });
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        inviteAgents
        select={() => true}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    // Initial retryRead exhaustion enters recovery.
    while (!owner.session.recovery?.snapshot().recovering)
      await act(() => vi.advanceTimersByTimeAsync(500));
    const spinner = await screen.findByRole("button", {
      name: "Retry agent list",
    });
    expect(spinner.closest("[role='status']")).toBeInTheDocument();

    // Advance past the 30-second notice delay: warning icon appears with reason.
    await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS));
    const warning = screen.getByRole("button", { name: "Retry agent list" });
    const alert = warning.closest("[role='alert']");
    expect(alert).toBeInTheDocument();
    expect(alert).toHaveTextContent(/Could not read agent inventory/);

    // Tab from search input to the warning button and press Enter.
    const search = screen.getByRole("searchbox");
    expect(search).toHaveFocus();
    failRelay = false;
    await user.tab();
    expect(warning).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry agent list" }),
      ).toBeNull(),
    );
    expect(
      await screen.findByRole("button", { name: /Recovered Agent/ }),
    ).toBeEnabled();
    // Focus returns to the search input instead of dropping to document.body.
    expect(search).toHaveFocus();
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("shows the warning icon immediately on a permanent failure and does not loop", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let reads = 0;
  const { owner } = createPickerSession({
    onInventory: async () => {
      reads++;
      throw new ReadError("denied", "Relay read failed (403)", 403);
    },
  });
  const user = userEvent.setup({
    advanceTimers: (ms) => vi.advanceTimersByTime(ms),
  });
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        inviteAgents
        select={() => true}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));

    const warning = await screen.findByRole("button", {
      name: "Retry agent list",
    });
    expect(warning.closest("[role='alert']")).toBeInTheDocument();
    expect(reads).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS * 2));
    expect(reads).toBe(1);
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("retries a partial read without listed library rows disappearing", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const localKey = "d".repeat(64);
  const relayKey = "e".repeat(64);
  let failRelay = true;
  let releaseSecondRelay: (() => void) | undefined;
  let relayCalls = 0;
  const { owner, viewer } = createPickerSession({
    readAgentLibrary: async () => ({
      definitions: [],
      identities: [{ pubkey: localKey, name: "Local Agent" }],
    }),
    onInventory: async () => {
      relayCalls++;
      if (failRelay)
        throw new ReadError("unavailable", "Relay read failed (502)", 502);
      if (releaseSecondRelay)
        await new Promise<void>((resolve) => {
          const prev = releaseSecondRelay;
          releaseSecondRelay = () => {
            prev?.();
            resolve();
          };
        });
      return [
        signed(viewer, {
          kind: 30177,
          tags: [["d", relayKey]],
          content: JSON.stringify({ name: "Relay Agent" }),
        }),
      ];
    },
  });
  const user = userEvent.setup({
    advanceTimers: (ms) => vi.advanceTimersByTime(ms),
  });
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        inviteAgents
        select={() => true}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    while (!owner.session.recovery?.snapshot().recovering)
      await act(() => vi.advanceTimersByTimeAsync(500));

    // Partial read: local row is listed and enabled, complete is false, spinner shown.
    expect(
      await screen.findByRole("button", { name: /Local Agent/ }),
    ).toBeEnabled();
    expect(owner.session.agentChoices.snapshot().complete).toBe(false);
    expect(
      screen
        .getByRole("button", { name: "Retry agent list" })
        .closest("[role='status']"),
    ).toBeInTheDocument();

    // Start the background recovery retry and hold it in flight.
    let done!: () => void;
    releaseSecondRelay = () => done?.();
    const wait = new Promise<void>((resolve) => {
      done = resolve;
    });
    const before = relayCalls;
    failRelay = false;
    const nextDelay =
      RECOVERY_DELAYS_MS[owner.session.recovery?.snapshot().attempt ?? 0] ??
      1_000;
    await act(() => vi.advanceTimersByTimeAsync(nextDelay));
    expect(relayCalls).toBe(before + 1);
    // While the retry is in flight, Local Agent MUST remain listed and enabled.
    expect(screen.getByRole("button", { name: /Local Agent/ })).toBeEnabled();
    expect(owner.session.agentChoices.snapshot().complete).toBe(false);

    const finish = releaseSecondRelay;
    releaseSecondRelay = undefined;
    await act(async () => {
      finish?.();
      await wait;
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry agent list" }),
      ).toBeNull(),
    );
    expect(screen.getByRole("button", { name: /Local Agent/ })).toBeEnabled();
    expect(
      await screen.findByRole("button", { name: /Relay Agent/ }),
    ).toBeEnabled();
    expect(owner.session.agentChoices.snapshot().complete).toBe(true);
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("shows loading status then inline LoadStatusIndicator for legacy teams failures", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let failCatalog = true;
  let holdCatalog = true;
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });
  const { owner } = createPickerSession({
    onCatalog: async () => {
      if (holdCatalog) await catalogGate;
      if (failCatalog)
        throw new ReadError("unavailable", "Relay read failed (502)", 502);
      return [];
    },
  });
  const user = userEvent.setup({
    advanceTimers: (ms) => vi.advanceTimersByTime(ms),
  });
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        select={() => true}
        selectTeam={() => true}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));

    // Non-error loading state stays visible while the catalog first loads.
    expect(
      await screen.findByText("Loading legacy teams…"),
    ).toBeInTheDocument();
    holdCatalog = false;
    await act(async () => {
      releaseCatalog();
      await catalogGate;
    });

    // While retrying transiently (< 30s): inline spinner, no visible error paragraph.
    const spinner = await screen.findByRole("button", {
      name: "Retry legacy teams",
    });
    expect(spinner.closest("[role='status']")).toBeInTheDocument();
    expect(
      screen.queryByText("Could not load legacy teams. Retry to refresh."),
    ).toBeNull();

    // After 30 seconds: inline warning icon with tooltip reason, still no visible row.
    await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS));
    const warning = screen.getByRole("button", { name: "Retry legacy teams" });
    const alert = warning.closest("[role='alert']");
    expect(alert).toBeInTheDocument();
    expect(alert).toHaveTextContent(/workspace defaults and saved teams/);

    // Recovers automatically on next retry.
    failCatalog = false;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry legacy teams" }),
      ).toBeNull(),
    );
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("combines archive info and community search failures into one inline indicator and retries both", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let failDirectory = true;
  let failArchives = true;
  let directoryCalls = 0;
  let archiveCalls = 0;
  const { owner } = createPickerSession({
    onDirectory: async () => {
      directoryCalls++;
      if (failDirectory) throw new Error("directory down");
      return [];
    },
    onArchives: async () => {
      archiveCalls++;
      if (failArchives) throw new ReadError("denied", "Denied (403)", 403);
      return [];
    },
  });
  const user = userEvent.setup();
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        select={() => true}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    const retry = await screen.findByRole("button", {
      name: "Retry failed reads",
    });
    const alert = retry.closest("[role='alert']");
    expect(alert).toBeInTheDocument();
    expect(alert).toHaveTextContent(/Could not search community people/);
    expect(alert).toHaveTextContent(/Archive|Denied|archived/i);

    const beforeDirectory = directoryCalls;
    const beforeArchives = archiveCalls;
    failDirectory = false;
    await user.click(retry);
    // Directory recovered; archive failure remains as the single source.
    await waitFor(() =>
      expect(directoryCalls).toBeGreaterThan(beforeDirectory),
    );
    await waitFor(() => expect(archiveCalls).toBeGreaterThan(beforeArchives));
    const archiveRetry = await screen.findByRole("button", {
      name: "Retry archive information",
    });
    failArchives = false;
    await user.click(archiveRetry);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry archive information" }),
      ).toBeNull(),
    );
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("shows channel membership and member name failures inline and resets name retry priority", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const channel2 = "22222222-2222-4222-8222-222222222222";
  const member2 = keypair();
  let failRoster = true;
  let failProfiles = true;
  const profilePriorities: (string | undefined)[] = [];
  const { owner, relay, viewer, member } = createPickerSession({
    onRoster: async () => {
      if (failRoster) throw new ReadError("denied", "Denied (403)", 403);
      return [
        roster(relay, CHANNEL, [viewer.pubkey, member.pubkey]),
        metadata(relay, CHANNEL, "General"),
        roster(relay, channel2, [viewer.pubkey, member2.pubkey]),
        metadata(relay, channel2, "Second"),
      ];
    },
    onProfiles: async (priority) => {
      profilePriorities.push(priority);
      if (failProfiles) throw new ReadError("denied", "Denied (403)", 403);
      return [];
    },
  });
  const user = userEvent.setup();
  try {
    const view = render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        select={() => true}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    const rosterRetry = await screen.findByRole("button", {
      name: "Retry channel membership",
    });
    expect(rosterRetry.closest("[role='alert']")).toHaveTextContent(
      "Could not refresh channel membership.",
    );
    failRoster = false;
    await user.click(rosterRetry);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry channel membership" }),
      ).toBeNull(),
    );

    // Once membership loads, member names fail on initial background read.
    const namesRetry = await screen.findByRole("button", {
      name: "Retry member names",
    });
    expect(namesRetry.closest("[role='alert']")).toHaveTextContent(
      "Names unavailable. Exact public keys still identify recipients.",
    );
    expect(profilePriorities[0]).toBe("background");

    // Manual Retry runs once at foreground priority.
    failProfiles = false;
    await user.click(namesRetry);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry member names" }),
      ).toBeNull(),
    );
    expect(profilePriorities[1]).toBe("foreground");

    // A later member-name read in the same picker returns to background priority.
    view.rerender(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={channel2}
        disabled={false}
        select={() => true}
      />,
    );
    await waitFor(() => expect(profilePriorities.length).toBe(3));
    expect(profilePriorities[2]).toBe("background");
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("keeps the indicator compact on touch devices, reveals the reason on demand, and restores search focus on recovery", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn((query: string) => ({
    matches: query === "(hover: none)",
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  let mode: "denied" | "transient" | "ready" = "denied";
  const { owner } = createPickerSession({
    onInventory: async () => {
      if (mode === "denied") throw new ReadError("denied", "Denied (403)", 403);
      if (mode === "transient")
        throw new ReadError("unavailable", "Relay read failed (503)", 503);
      return [];
    },
  });
  const user = userEvent.setup({
    advanceTimers: (ms) => vi.advanceTimersByTime(ms),
  });
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        inviteAgents
        select={() => true}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    const trigger = await screen.findByRole("button", {
      name: "Agent list problem",
    });
    const alert = screen.getByRole("alert");
    expect(alert).toContainElement(trigger);
    expect(alert).toHaveTextContent(/Could not read agent inventory/);
    expect(
      screen.queryByRole("button", { name: "Retry agent list" }),
    ).toBeNull();

    // Tapping the icon reveals the reason and Retry action in a compact popover.
    await user.click(trigger);
    const problemDialog = await screen.findByRole("dialog", {
      name: "Agent list problem",
    });
    expect(problemDialog).toHaveTextContent(/Could not read agent inventory/);
    const retryAction = await screen.findByRole("button", {
      name: "Retry agent list",
    });
    expect(retryAction).toHaveTextContent("Retry");

    // Switch to transient failure, tap Retry to enter recovery, then open the
    // status popover and let automatic recovery clear it while the dialog holds focus.
    mode = "transient";
    await user.click(retryAction);
    while (!owner.session.recovery?.snapshot().recovering)
      await act(() => vi.advanceTimersByTimeAsync(500));
    const statusTrigger = await screen.findByRole("button", {
      name: "Agent list status",
    });
    await user.click(statusTrigger);
    const dialog = await screen.findByRole("dialog", {
      name: "Agent list status",
    });
    act(() => dialog.focus());
    expect(dialog).toHaveFocus();

    mode = "ready";
    const nextDelay =
      RECOVERY_DELAYS_MS[owner.session.recovery?.snapshot().attempt ?? 0] ??
      1_000;
    await act(() => vi.advanceTimersByTimeAsync(nextDelay));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Agent list status" }),
      ).toBeNull(),
    );
    expect(screen.getByRole("searchbox")).toHaveFocus();
  } finally {
    window.matchMedia = originalMatchMedia;
    warn.mockRestore();
    owner.dispose();
  }
});

it("preserves agent-list recovery backoff and warning when inline MentionCompletion remounts per keystroke", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let reads = 0;
  const { owner } = createPickerSession({
    onInventory: async () => {
      reads++;
      throw new ReadError("unavailable", "Relay read failed (503)", 503);
    },
  });
  let published:
    | import("../../features/conversation/contracts").CompletionResult
    | undefined;
  const publish = (
    result: import("../../features/conversation/contracts").CompletionResult,
  ) => {
    published = result;
    return () => {};
  };
  const props = (query: string) => ({
    session: owner.session,
    scope: "test",
    channelId: CHANNEL,
    inviteAgents: true,
    observation: {
      text: `@${query}`,
      start: query.length + 1,
      end: query.length + 1,
      revision: query.length,
    },
    query: { start: 0, end: query.length + 1, query },
    publish,
  });
  try {
    const view = render(<MentionCompletion key="0" {...props("")} />);
    while (!owner.session.recovery?.snapshot().recovering)
      await act(() => vi.advanceTimersByTimeAsync(500));
    // During the quiet retry window (< 30s), status + Retry still hold Enter.
    expect(owner.session.recovery?.snapshot().shown).toBe(false);
    expect(published?.status).toBe(
      "Reconnecting. Agents load when the connection is back.",
    );
    expect(published?.retry).toBeDefined();

    await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS));
    expect(owner.session.recovery?.snapshot().shown).toBe(true);
    expect(published?.status).toContain("Could not load agents");
    expect(published?.retry).toBeDefined();

    // Keystroke remounts MentionCompletion with a new key: warning and backoff stay intact.
    const attemptBefore = owner.session.recovery?.snapshot().attempt;
    const readsBefore = reads;
    view.rerender(<MentionCompletion key="1" {...props("L")} />);
    await act(() => Promise.resolve());
    expect(owner.session.recovery?.snapshot().shown).toBe(true);
    expect(owner.session.recovery?.snapshot().attempt).toBe(attemptBefore);
    expect(published?.status).toContain("Could not load agents");
    expect(published?.retry).toBeDefined();
    expect(reads).toBe(readsBefore);

    // Unmatched multi-word prose closes the inline menu and stops recovery retries
    // even while the completion provider stays mounted.
    view.rerender(<MentionCompletion key="2" {...props("Zed is typing")} />);
    await act(() => Promise.resolve());
    expect(owner.session.recovery?.snapshot().recovering).toBe(false);
    const readsAfterProse = reads;
    await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS));
    expect(reads).toBe(readsAfterProse);

    // Returning to an accepted query resumes recovery, and unmounting stops it.
    view.rerender(<MentionCompletion key="3" {...props("Zed")} />);
    await act(() => Promise.resolve());
    expect(owner.session.recovery?.snapshot().recovering).toBe(true);

    view.unmount();
    await act(() => Promise.resolve());
    expect(owner.session.recovery?.snapshot().recovering).toBe(false);
    const readsAfterUnmount = reads;
    await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS));
    expect(reads).toBe(readsAfterUnmount);
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("inline MentionCompletion Retry rereads a failed agent library even without inviteAgents", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const agentKey = "f".repeat(64);
  let failRelay = true;
  let reads = 0;
  let releaseRetry: (() => void) | undefined;
  const { owner, viewer } = createPickerSession({
    onInventory: async () => {
      reads++;
      if (failRelay) throw new ReadError("denied", "Denied (403)", 403);
      await new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      return [
        signed(viewer, {
          kind: 30177,
          tags: [["d", agentKey]],
          content: JSON.stringify({ name: "Recovered Inline" }),
        }),
      ];
    },
  });
  let published:
    | import("../../features/conversation/contracts").CompletionResult
    | undefined;
  const publish = (
    result: import("../../features/conversation/contracts").CompletionResult,
  ) => {
    published = result;
    return () => {};
  };
  try {
    // Load the roster and fail the library (as the naming plugin does on startup).
    owner.session.channels.ensureList();
    await owner.session.agentLibrary.refresh();
    expect(reads).toBe(1);
    expect(owner.session.agentLibrary.snapshot().status).toBe("error");

    render(
      <MentionCompletion
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        inviteAgents={false}
        observation={{ text: "@", start: 1, end: 1, revision: 1 }}
        query={{ start: 0, end: 1, query: "" }}
        publish={publish}
      />,
    );
    await waitFor(() => expect(published?.retry).toBeDefined());
    expect(published?.status).toContain("Could not load agents");

    failRelay = false;
    act(() => published?.retry?.());
    await waitFor(() => expect(releaseRetry).toBeDefined());
    expect(reads).toBe(2);
    // Repeated Retry presses join the in-flight manual read instead of aborting it.
    act(() => published?.retry?.());
    act(() => published?.retry?.());
    expect(reads).toBe(2);

    act(() => releaseRetry?.());
    await waitFor(() =>
      expect(owner.session.agentLibrary.snapshot().status).toBe("ready"),
    );
    expect(
      owner.session.agentLibrary.snapshot().identities.map((a) => a.pubkey),
    ).toEqual([agentKey]);
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("keeps archive and channel membership indicators mounted with focus while a retry is in flight", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let archiveReads = 0;
  let releaseArchiveRetry: (() => void) | undefined;
  let rosterReads = 0;
  let releaseRosterRetry: (() => void) | undefined;
  const { owner, relay, viewer, member } = createPickerSession({
    onArchives: async () => {
      archiveReads++;
      if (archiveReads === 1)
        throw new ReadError("denied", "Denied (403)", 403);
      await new Promise<void>((resolve) => {
        releaseArchiveRetry = resolve;
      });
      return [];
    },
    onRoster: async () => {
      rosterReads++;
      if (rosterReads === 1) throw new ReadError("denied", "Denied (403)", 403);
      if (rosterReads === 2) {
        await new Promise<void>((resolve) => {
          releaseRosterRetry = resolve;
        });
      }
      return [
        roster(relay, CHANNEL, [viewer.pubkey, member.pubkey]),
        metadata(relay, CHANNEL, "General"),
      ];
    },
  });
  const user = userEvent.setup();
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        select={() => true}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    const retry = await screen.findByRole("button", {
      name: "Retry failed reads",
    });
    retry.focus();
    expect(retry).toHaveFocus();

    // Clicking Retry transitions both sources to status="loading" (clearing error).
    // The indicator must stay mounted and focused until both retries settle.
    await user.click(retry);
    await waitFor(() => expect(releaseArchiveRetry).toBeDefined());
    await waitFor(() => expect(releaseRosterRetry).toBeDefined());
    expect(owner.session.archives?.snapshot().status).toBe("loading");
    expect(owner.session.channels.list().status).toBe("loading");
    expect(
      screen.getByRole("button", { name: "Retry failed reads" }),
    ).toHaveFocus();

    // Settling archives alone leaves channel membership mounted and focused.
    act(() => releaseArchiveRetry?.());
    const rosterOnly = await screen.findByRole("button", {
      name: "Retry channel membership",
    });
    expect(rosterOnly).toHaveFocus();

    // Settling channel membership clears the indicator and restores search focus.
    act(() => releaseRosterRetry?.());
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry channel membership" }),
      ).toBeNull(),
    );
    expect(screen.getByRole("searchbox")).toHaveFocus();
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});

it("keeps Retry mounted, busy, and focused across a non-transient agent retry without restarting or inserting on repeat Enter", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const agentKey = "9".repeat(64);
  let reads = 0;
  let releaseRetry: (() => void) | undefined;
  const select = vi.fn(() => true);
  const { owner, viewer } = createPickerSession({
    onInventory: async () => {
      reads++;
      if (reads === 1) throw new ReadError("denied", "Denied (403)", 403);
      await new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      return [
        signed(viewer, {
          kind: 30177,
          tags: [["d", agentKey]],
          content: JSON.stringify({ name: "Recovered Permanent" }),
        }),
      ];
    },
  });
  const user = userEvent.setup();
  try {
    render(
      <MentionPicker
        session={owner.session}
        scope="test"
        channelId={CHANNEL}
        disabled={false}
        inviteAgents
        select={select}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    const retry = await screen.findByRole("button", {
      name: "Retry agent list",
    });
    expect(reads).toBe(1);
    retry.focus();
    expect(retry).toHaveFocus();

    // First Enter starts one foreground retry, keeps focus on Retry, and marks it busy.
    await user.keyboard("{Enter}");
    await waitFor(() => expect(releaseRetry).toBeDefined());
    expect(reads).toBe(2);
    const busyRetry = screen.getByRole("button", { name: "Retry agent list" });
    expect(busyRetry).toHaveFocus();
    expect(busyRetry).toHaveAttribute("aria-busy", "true");

    // Repeated Enter while retrying must neither insert the highlighted member
    // nor cancel and restart the in-flight read.
    await user.keyboard("{Enter}{Enter}");
    expect(select).not.toHaveBeenCalled();
    expect(reads).toBe(2);
    expect(busyRetry).toHaveFocus();

    // Settling the read loads the agent, removes Retry, and restores search focus.
    act(() => releaseRetry?.());
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry agent list" }),
      ).toBeNull(),
    );
    expect(
      await screen.findByRole("button", { name: /Recovered Permanent/ }),
    ).toBeVisible();
    expect(screen.getByRole("searchbox")).toHaveFocus();
    expect(select).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    owner.dispose();
  }
});
