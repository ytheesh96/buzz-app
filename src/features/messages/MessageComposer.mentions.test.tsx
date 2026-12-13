// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { mentionHistory } from "./mention-history";
import { expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerCompletion,
  CompletionPending,
  CompletionResolution,
} from "../conversation/contracts";
import { MENTION_RESOLVE_TIMEOUT_MS } from "../conversation/completion";
import { mentionQuery } from "../../bundled/mentions/mention-query";
import { MentionCompletion } from "../../bundled/mentions/MentionCompletion";
import type { MentionRecipient } from "./mention-draft";
import type { Agents } from "../agents/service";
import type { MessageComposerProps } from "./MessageComposer";
import type { RelaySession } from "../relay/session";
import { readView, writeView } from "../../shared/view-state";
import { setRememberAgentsPreference } from "./mention-preferences";
import * as modelStorage from "./solo-model-picks-storage";
import { MENTION_END_KEYS } from "./mention-draft";
import {
  first,
  second,
  soloList,
  choicesLoaded,
  mount,
  outsideNotice,
  addSwitch,
  deferred,
  sessionAgents,
  mountPendingMention,
} from "./MessageComposer.test-helpers";

// Pass-through spies: the real renderers run; tests count chip redraws.
vi.mock("./MessageMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageMarkdown")>();
  return { ...actual, MessageMarkdown: vi.fn(actual.MessageMarkdown) };
});
vi.mock("../../shared/design-system/ui/InlineChip", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../shared/design-system/ui/InlineChip")
    >();
  return { ...actual, InlineChip: vi.fn(actual.InlineChip) };
});

vi.mock(
  "./solo-model-picks-storage",
  () => import("./solo-model-picks-storage-testing"),
);

it("holds an undecided name on closing punctuation, which stays after the chip", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const outcome = deferred<MentionRecipient | null>();
  try {
    expect(h.hold("honey", outcome.promise, "'")).toBe(false);
    expect(h.input()).toHaveValue("@honey'");
    expect(h.chip("honey")).toHaveAttribute("aria-busy", "true");
    await h.user.keyboard("s turn");
    await act(async () => outcome.resolve(first));
    expect(h.input()).toHaveValue("@Honey's turn");
    expect(h.chip("honey")).toBeNull();
    h.submit();
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      "@Honey's turn",
      [first.pubkey],
      [],
    );
  } finally {
    outcome.resolve(null);
  }
});

it("leaves Space literal beside a loaded longer member name and selects that name on the next Space", async () => {
  // The real chooser over the real `@` syntax, with the directory read held:
  // `Mira Example` continues `mira` whatever the read finds, so the first
  // Space is prose, not a pending chip, and the query stays open for the word
  // that completes the name.
  const completions: readonly Contribution<ComposerCompletion>[] = [
    {
      id: "mentions",
      key: "buzz.mentions/mentions",
      pluginId: "buzz.mentions",
      endKeys: MENTION_END_KEYS,
      style: "mention",
      revision: "1",
      title: "Mention",
      match: ({ text, start }) => mentionQuery(text, start),
      component: MentionCompletion,
    },
  ];
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const h = mount({
    extensions: {
      tools: none,
      inline: none,
      completions: { snapshot: () => completions, subscribe: () => () => {} },
    },
  });
  const people = vi.fn(() => new Promise<never>(() => {}));
  h.retarget({
    session: {
      ...h.session,
      channels: { ...h.session.channels, ensureList: () => {} },
      directMessages: { people },
    } as unknown as RelaySession,
  });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Mira Example" }],
      [second.pubkey, { name: "Other Member" }],
    ]),
  );
  const chip = () =>
    within(h.input()).queryByRole("img", { name: /^Resolving mention / });
  await h.user.type(h.input(), "@mira");
  // The chooser has published for `mira` once its row shows.
  await screen.findByRole("option", { name: /Mira Example/ });
  await h.user.keyboard(" ");
  expect(h.input()).toHaveValue("@mira ");
  expect(chip()).toBeNull();
  await h.user.keyboard("Example hi");
  expect(h.input()).toHaveValue("@Mira Example hi");
  expect(chip()).toBeNull();
  expect(
    within(
      screen.getByRole("region", { name: "Explicit mentions" }),
    ).getAllByRole("button"),
  ).toHaveLength(1);
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "@Mira Example hi",
    [first.pubkey],
    [],
  );
});

/** The real chooser over the real `@` syntax with `Mira Example` only in the
 * directory and every member named, so the first Space is undecided. Each
 * `people` read is held until the test releases it. */
function mountDirectoryMention(
  options: { agents?: Agents; channel?: object; session?: object } = {},
) {
  const completions: readonly Contribution<ComposerCompletion>[] = [
    {
      id: "mentions",
      key: "buzz.mentions/mentions",
      pluginId: "buzz.mentions",
      endKeys: MENTION_END_KEYS,
      style: "mention",
      revision: "1",
      title: "Mention",
      match: ({ text, start }) => mentionQuery(text, start),
      component: MentionCompletion,
    },
  ];
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const h = mount(
    {
      extensions: {
        tools: none,
        inline: none,
        completions: {
          snapshot: () => completions,
          subscribe: () => () => {},
        },
      },
    },
    undefined,
    undefined,
    options.agents,
  );
  const list = {
    status: "ready",
    channels: h.session.channels
      .list()
      .channels.map((channel) => ({ ...channel, ...options.channel })),
  };
  type Page = { people: readonly MentionRecipient[]; hasMore: boolean };
  const reads: ((page: Page) => void)[] = [];
  const people = vi.fn(
    (query: string) =>
      new Promise<Page>((resolve) => {
        reads.push(resolve);
        void query;
      }),
  );
  h.retarget({
    session: {
      ...h.session,
      channels: {
        ...h.session.channels,
        list: () => list,
        ensureList: () => {},
      },
      directMessages: { people },
      memberAdditions: { add: vi.fn() },
      ...options.session,
    } as unknown as RelaySession,
  });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Other Member" }],
      [second.pubkey, { name: "Another Member" }],
    ]),
  );
  return {
    ...h,
    people,
    /** Answer every read made so far with `page`. */
    release: (page: Page) =>
      act(async () => {
        for (const read of reads.splice(0)) read(page);
      }),
    chip: (name: string) =>
      within(h.input()).queryByRole("img", {
        name: `Resolving mention ${name}`,
      }),
    recipients: () =>
      within(
        screen.getByRole("region", { name: "Explicit mentions" }),
      ).getAllByRole("button"),
    /** Type `@mira`, wait for the chooser to publish, then type Space. */
    async holdMira() {
      await h.user.type(h.input(), "@mira");
      await screen.findByText("Searching community…");
      await h.user.keyboard(" ");
      expect(h.input()).toHaveValue("@mira ");
      expect(this.chip("mira")).toHaveAttribute("aria-busy", "true");
    },
  };
}
const mira = { pubkey: "c".repeat(64), name: "Mira Example" };

/** The owner's agent in another community, as `Agents.joinable()` offers it. */
function elsewhereAgent(agent: MentionRecipient) {
  const snapshot = { agents: [], teams: [] };
  const types: never[] = [];
  const joinable = [
    { key: agent.pubkey, ...agent, relay: "wss://oss.example.com" },
  ];
  return {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    find: () => undefined,
    types: () => types,
    joinable: () => joinable,
    join: vi.fn(),
  } as unknown as Agents;
}

it("returns a pending mention to prose when a member shares its name with the owner's agent from another community", async () => {
  // The chooser counts the other community's agent as a local namesake, so
  // Space holds a chip; the resolver must decide over the same set.
  const h = mountDirectoryMention({
    agents: elsewhereAgent({ pubkey: "e".repeat(64), name: "Mira" }),
    channel: { channelType: "stream" },
  });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Mira" }],
      [second.pubkey, { name: "Another Member" }],
    ]),
  );
  await h.user.type(h.input(), "@mira");
  await screen.findByRole("option", { name: /In oss\.example\.com/ });
  await h.user.keyboard(" ");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [], hasMore: false });
  await waitFor(() => expect(h.chip("mira")).toBeNull());
  expect(h.input()).toHaveValue("@mira ");
  expect(
    screen.queryByRole("region", { name: "Explicit mentions" }),
  ).toBeNull();
  h.submit();
  await act(async () => {});
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([]);
});

it("settles a pending mention into the owner's agent from another community that is archived here, as Tab would", async () => {
  const rocket = { pubkey: "e".repeat(64), name: "Rocket" };
  const archives = { status: "ready" as const, archived: [rocket.pubkey] };
  const h = mountDirectoryMention({
    agents: elsewhereAgent(rocket),
    channel: { channelType: "stream" },
    session: {
      archives: {
        snapshot: () => archives,
        subscribe: () => () => {},
        state: (key: string) =>
          key === rocket.pubkey ? "archived" : "not-archived",
        ensure: async () => {},
      },
    },
  });
  // A member's name still unknown keeps the chooser from deciding Space.
  h.setProfiles(new Map([[first.pubkey, { name: "Other Member" }]]));
  await h.user.type(h.input(), "@rocket");
  await screen.findByRole("option", { name: /Rocket/ });
  await h.user.keyboard(" ");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [], hasMore: false });
  await waitFor(() => expect(h.input()).toHaveValue("@Rocket "));
  expect(h.chip("rocket")).toBeNull();
  expect(h.recipients()).toHaveLength(1);
  h.submit();
  expect(await screen.findByRole("dialog")).toHaveTextContent(
    /Bring Rocket into/,
  );
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("extends a pending chip over the typed words that complete the one longer directory name continuing it", async () => {
  const h = mountDirectoryMention();
  await h.holdMira();
  await h.user.keyboard("Example hi");
  expect(h.input()).toHaveValue("@mira Example hi");
  // The resolver reads the page at once; the chooser unmounted with the chip.
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [mira], hasMore: false });
  await waitFor(() => expect(h.input()).toHaveValue("@Mira Example hi"));
  expect(h.chip("mira")).toBeNull();
  expect(h.chip("mira Example")).toBeNull();
  expect(h.recipients()).toHaveLength(1);
  // The extended chip's `@` opened no query.
  expect(screen.queryByRole("listbox")).toBeNull();
  // Outside the channel and not switched on: sent as a reference.
  expect(outsideNotice()).toHaveTextContent(
    "Mira Example isn't in this channel and won't be notified.",
  );
  h.submit();
  await act(async () => {});
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Mira Example hi",
    [],
  ]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([mira.pubkey]);
});

it("keeps the separator typed after the words a pending chip extends over, so later text does not join the name", async () => {
  // The page lands while the draft ends at `Example `: the remainder that
  // spells the name is `Example`, not `Example ` (`normalizeName` trims, so
  // both spell it), and the Space stays outside the chip.
  const h = mountDirectoryMention();
  await h.holdMira();
  await h.user.keyboard("Example ");
  expect(h.input()).toHaveValue("@mira Example ");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [mira], hasMore: false });
  await waitFor(() => expect(h.input()).toHaveValue("@Mira Example "));
  expect(h.chip("mira")).toBeNull();
  expect(h.recipients()).toHaveLength(1);
  await h.user.keyboard("hi");
  expect(h.input()).toHaveValue("@Mira Example hi");
  expect(h.recipients()).toHaveLength(1);
  h.submit();
  await act(async () => {});
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Mira Example hi",
    [],
  ]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([mira.pubkey]);
});

it("keeps Enter from sending while the mention popup is still searching", async () => {
  const h = mountDirectoryMention();
  await h.user.type(h.input(), "Hey @mira");
  await screen.findByText("Searching community…");
  expect(screen.queryByRole("option")).toBeNull();
  await h.user.keyboard("{Enter}");
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue("Hey @mira");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [mira], hasMore: false });
  await screen.findByRole("option", { name: /Mira Example/ });
  await h.user.keyboard("{Enter}");
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue("Hey @Mira Example ");
});

it("extends a chip held on punctuation over the rest of the longer member name it starts", async () => {
  // A member name still loading keeps `Pat O` from selecting, so `'` holds
  // it. The search then finds that member, `Pat O'Brien`; the words typed
  // after the chip start with the `'` that held it and complete that name.
  const h = mountDirectoryMention();
  const pat = { pubkey: second.pubkey, name: "Pat O'Brien" };
  h.setProfiles(new Map([[first.pubkey, { name: "Pat O" }]]));
  await h.user.type(h.input(), "@Pat O");
  await screen.findByText("Searching community…");
  await h.user.keyboard("'");
  expect(h.input()).toHaveValue("@Pat O'");
  expect(h.chip("Pat O")).toHaveAttribute("aria-busy", "true");
  await h.user.keyboard("Brien");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [pat], hasMore: false });
  await waitFor(() => expect(h.input()).toHaveValue("@Pat O'Brien"));
  expect(h.chip("Pat O")).toBeNull();
  expect(h.chip("Pat O'Brien")).toBeNull();
  expect(h.recipients()).toHaveLength(1);
  h.submit();
  await act(async () => {});
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Pat O'Brien",
    [pat.pubkey],
  ]);
});

it("resolves a chip held on punctuation to the member's name when only a longer outside name continues it", async () => {
  // As above, but `Pat O'Brien` is outside the channel: an outside name
  // never makes a member's exact name ambiguous, so the chip mentions the
  // member and the rest stays prose.
  const h = mountDirectoryMention();
  const outside = { pubkey: "f".repeat(64), name: "Pat O'Brien" };
  h.setProfiles(new Map([[first.pubkey, { name: "Pat O" }]]));
  await h.user.type(h.input(), "@Pat O");
  await screen.findByText("Searching community…");
  await h.user.keyboard("'s here");
  expect(h.chip("Pat O")).toHaveAttribute("aria-busy", "true");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [outside], hasMore: false });
  await waitFor(() => expect(h.chip("Pat O")).toBeNull());
  expect(h.input()).toHaveValue("@Pat O's here");
  expect(h.recipients()).toHaveLength(1);
  h.submit();
  await act(async () => {});
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Pat O's here",
    [first.pubkey],
  ]);
});

it("selects a longer directory name on the Space that completes it when its page arrived before the first Space", async () => {
  // The slow typist: a known longer name declines the first Space outright
  // (`continuedMention`), the query stays open, and the second Space selects.
  const h = mountDirectoryMention();
  await h.user.type(h.input(), "@mira");
  await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
  await h.release({ people: [mira], hasMore: false });
  await screen.findByRole("option", { name: /Mira Example/ });
  await h.user.keyboard(" ");
  expect(h.input()).toHaveValue("@mira ");
  expect(h.chip("mira")).toBeNull();
  // The complete page for `mira` already answers every query extending it,
  // so the name shows on each keystroke with no further read.
  await h.user.keyboard("Example hi");
  expect(h.input()).toHaveValue("@Mira Example hi");
  expect(h.recipients()).toHaveLength(1);
  expect(h.people).toHaveBeenCalledOnce();
});

it.each(["'s turn", ", please look"])(
  "tags a member whose full name is typed straight into %j",
  async (rest) => {
    const h = mountDirectoryMention();
    await h.user.type(h.input(), `@Other Member${rest}`);
    expect(h.input()).toHaveValue(`@Other Member${rest}`);
    expect(h.recipients()).toHaveLength(1);
    h.submit();
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      `@Other Member${rest}`,
      [first.pubkey],
      [],
    );
  },
);

it.each([
  ["Pat O", "Pat O'Brien"],
  ["Wes", "Wes’s Honey"],
])(
  "types punctuation after %j into the query while the known %j continues with it",
  async (shorter, longer) => {
    const h = mountDirectoryMention();
    h.setProfiles(
      new Map([
        [first.pubkey, { name: shorter }],
        [second.pubkey, { name: longer }],
      ]),
    );
    await h.user.type(h.input(), `@${shorter}`);
    await screen.findByRole("option", { name: new RegExp(longer) });
    const key = longer.charAt(shorter.length);
    await h.user.keyboard(key);
    expect(h.input()).toHaveValue(`@${shorter}${key}`);
    expect(
      screen.queryByRole("region", { name: "Explicit mentions" }),
    ).toBeNull();
    // The query now continues only the longer name, which the rest selects.
    await h.user.keyboard(`${longer.slice(shorter.length + 1)},`);
    expect(h.input()).toHaveValue(`@${longer},`);
    h.submit();
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      `@${longer},`,
      [second.pubkey],
      [],
    );
  },
);

it.each([
  ["Wes", "Wes Smith"],
  ["Pat O", "Pat O'Brien"],
])(
  "mentions the member %j when the listed outside %j is typed out in full",
  async (member, outside) => {
    // An outside longer name never blocks a member's exact name, so the Space
    // or punctuation inside it selects the member and the rest stays text.
    // Only the list can choose the outside name (README section 5).
    const h = mountDirectoryMention();
    h.setProfiles(
      new Map([
        [first.pubkey, { name: member }],
        [second.pubkey, { name: "Another Member" }],
      ]),
    );
    await h.user.type(h.input(), `@${member}`);
    await waitFor(() => expect(h.people).toHaveBeenCalled());
    await h.release({
      people: [{ pubkey: "f".repeat(64), name: outside }],
      hasMore: false,
    });
    await screen.findByRole("option", { name: new RegExp(outside) });
    await h.user.keyboard(`${outside.slice(member.length)} hi`);
    expect(h.input()).toHaveValue(`@${outside} hi`);
    expect(h.recipients()).toHaveLength(1);
    h.submit();
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      `@${outside} hi`,
      [first.pubkey],
      [],
    );
  },
);

/** A saved Solo chat as the app mounts it: the personal composer's roster
 * over the real chooser. The chat's signed member list has the viewer and
 * `Claude`; the viewer also owns `Claude Code`, which the roster offers from
 * outside the chat. */
function mountSavedSoloMention() {
  const viewer = "e".repeat(64);
  const claude = { pubkey: first.pubkey, name: "Claude" };
  const code = { pubkey: second.pubkey, name: "Claude Code" };
  const completions: readonly Contribution<ComposerCompletion>[] = [
    {
      id: "mentions",
      key: "buzz.mentions/mentions",
      pluginId: "buzz.mentions",
      endKeys: MENTION_END_KEYS,
      style: "mention",
      revision: "1",
      title: "Mention",
      match: ({ text, start }) => mentionQuery(text, start),
      component: MentionCompletion,
    },
  ];
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const h = mount(
    {
      extensions: {
        tools: none,
        inline: none,
        completions: {
          snapshot: () => completions,
          subscribe: () => () => {},
        },
      },
      soloConversation: true,
      ownSoloConversation: true,
      requireMention: true,
    },
    undefined,
    viewer,
  );
  const saved = {
    id: "channel",
    channelType: "solo" as const,
    members: [viewer, claude.pubkey],
  };
  const list = { status: "ready" as const, channels: [saved] };
  const addAgents = vi.fn(async () => {});
  h.retarget({
    session: {
      ...h.session,
      channels: {
        ...h.session.channels,
        list: () => list,
        ensureList: () => {},
      },
      channelWrites: { refreshMembership: async () => saved, addAgents },
    } as unknown as RelaySession,
  });
  h.setProfiles(
    new Map([
      [viewer, { name: "Viewer" }],
      [claude.pubkey, { name: claude.name, isAgent: true }],
      [code.pubkey, { name: code.name, isAgent: true }],
    ]),
  );
  return {
    ...h,
    claude,
    code,
    addAgents,
    /** The mention chips in the draft, by their text. */
    chips: () =>
      [...h.input().querySelectorAll("[data-source]")].map(
        (chip) => chip.textContent,
      ),
  };
}

it("mentions a saved Solo chat's member when the owner's longer-named agent outside it is typed out in full", async () => {
  const h = mountSavedSoloMention();
  h.setLibrary([h.claude, h.code]);
  await h.user.type(h.input(), "@Claude");
  await screen.findByRole("option", { name: /^Claude Code/ });
  await h.user.keyboard(" Code hi");
  expect(h.input()).toHaveValue("@Claude Code hi");
  expect(h.chips()).toEqual(["@Claude"]);
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Claude Code hi",
    [h.claude.pubkey],
  ]);
  expect(h.addAgents).not.toHaveBeenCalled();
});

it("resolves a saved Solo chat member's name held while the owner's agents load, beside the longer-named agent outside it", async () => {
  // No agent is listed until the library loads, so Space holds the name. The
  // resolver then applies the same rule over the settled roster.
  const h = mountSavedSoloMention();
  h.setLibrary([], "loading");
  await h.user.type(h.input(), "@Claude");
  await screen.findByText("Loading recipients…");
  await h.user.keyboard(" ");
  expect(h.input()).toHaveValue("@Claude ");
  expect(
    within(h.input()).getByRole("img", { name: "Resolving mention Claude" }),
  ).toHaveAttribute("aria-busy", "true");
  h.setLibrary([h.claude, h.code]);
  await waitFor(() =>
    expect(
      within(h.input()).queryByRole("img", { name: /^Resolving mention / }),
    ).toBeNull(),
  );
  expect(h.chips()).toEqual(["@Claude"]);
  expect(h.input()).toHaveValue("@Claude ");
});

it("still picks the owner's agent outside a saved Solo chat from the list, and sending adds it", async () => {
  const h = mountSavedSoloMention();
  h.setLibrary([h.claude, h.code]);
  await h.user.type(h.input(), "@Claude");
  const outside = await screen.findByRole("option", { name: /^Claude Code/ });
  // Listed as before: the roster's rows carry no "Adds to chat" detail.
  expect(outside).not.toHaveTextContent("Adds to chat");
  await h.user.keyboard("{ArrowDown}{Enter}");
  expect(h.input()).toHaveValue("@Claude Code ");
  expect(h.chips()).toEqual(["@Claude Code"]);
  await h.user.keyboard("hi");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Claude Code hi",
    [h.code.pubkey],
  ]);
  expect(h.addAgents).toHaveBeenCalledOnce();
  expect(h.addAgents.mock.calls[0]?.slice(0, 2)).toEqual([
    "channel",
    [h.code.pubkey],
  ]);
});

it("extends a pending chip to the one longer name the typed words complete when several continue it", async () => {
  const h = mountDirectoryMention();
  const examples = { pubkey: "d".repeat(64), name: "Mira Examples" };
  await h.holdMira();
  await h.user.keyboard("Examples hi");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [mira, examples], hasMore: false });
  await waitFor(() => expect(h.input()).toHaveValue("@Mira Examples hi"));
  expect(h.recipients()).toHaveLength(1);
  // Outside the channel and not switched on: sent as a reference.
  expect(outsideNotice()).toHaveTextContent(
    "Mira Examples isn't in this channel and won't be notified.",
  );
  h.submit();
  await act(async () => {});
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([examples.pubkey]);
});

it("returns the whole span to prose when the name a chip extended into is itself continued by a name the words do not complete", async () => {
  // `Mira Example Jr` continues `Mira Example` as that continued `mira`: the
  // chip extends once, the second resolution answers `continued` again over
  // the same page, and ` hi` completes nothing, so what was typed comes back.
  const h = mountDirectoryMention();
  const junior = { pubkey: "d".repeat(64), name: "Mira Example Jr" };
  await h.holdMira();
  await h.user.keyboard("Example hi");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [mira, junior], hasMore: false });
  await waitFor(() => expect(h.chip("mira")).toBeNull());
  expect(h.chip("mira Example")).toBeNull();
  expect(h.input()).toHaveValue("@mira Example hi");
  expect(h.input().querySelector("[data-source]")).toBeNull();
  expect(
    screen.queryByRole("region", { name: "Explicit mentions" }),
  ).toBeNull();
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "@mira Example hi",
    [],
    [],
  );
});

it.each([
  { case: "stop mid-name", typed: "Exam", text: "@mira Exam" },
  {
    case: "complete no longer name",
    typed: "Other hi",
    text: "@mira Other hi",
  },
])(
  "returns a pending chip to prose when the words typed after it $case",
  async ({ typed, text }) => {
    const h = mountDirectoryMention();
    await h.holdMira();
    await h.user.keyboard(typed);
    await waitFor(() => expect(h.people).toHaveBeenCalled());
    await h.release({ people: [mira], hasMore: false });
    await waitFor(() => expect(h.chip("mira")).toBeNull());
    expect(h.input()).toHaveValue(text);
    expect(h.input().querySelector("[data-source]")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Explicit mentions" }),
    ).toBeNull();
  },
);

it("selects a longer directory name on the Space that completes it after its page returned a pending chip to prose mid-word", async () => {
  // The page lands while the longer name is still being typed: the chip
  // returns to text, the chooser reopens over `mira Exam`, and the complete
  // page for `mira` already answers that query, so the name shows at once
  // and the Space after `ple` selects it without another read.
  const h = mountDirectoryMention();
  await h.holdMira();
  await h.user.keyboard("Exam");
  await waitFor(() => expect(h.people).toHaveBeenCalledOnce());
  await h.release({ people: [mira], hasMore: false });
  await waitFor(() => expect(h.input()).toHaveValue("@mira Exam"));
  expect(
    within(h.input()).queryByRole("img", { name: /^Resolving mention / }),
  ).toBeNull();
  await screen.findByRole("option", { name: /Mira Example/ });
  expect(screen.queryByText("Searching community…")).toBeNull();
  await h.user.keyboard("ple ");
  expect(h.input()).toHaveValue("@Mira Example ");
  expect(h.recipients()).toHaveLength(1);
  expect(h.people).toHaveBeenCalledOnce();
  await h.user.keyboard("hi");
  // Outside the channel and not switched on: sent as a reference.
  expect(outsideNotice()).toHaveTextContent(
    "Mira Example isn't in this channel and won't be notified.",
  );
  h.submit();
  await act(async () => {});
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Mira Example hi",
    [],
  ]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([mira.pubkey]);
});

it("selects a longer directory name on the Space that completes it after its page returned a pending chip to prose before the next word", async () => {
  const h = mountDirectoryMention();
  await h.holdMira();
  await waitFor(() => expect(h.people).toHaveBeenCalledOnce());
  await h.release({ people: [mira], hasMore: false });
  await waitFor(() => expect(h.chip("mira")).toBeNull());
  expect(h.input()).toHaveValue("@mira ");
  // `mira ` is admitted again: the page for `mira` names what continues it.
  await screen.findByRole("option", { name: /Mira Example/ });
  expect(screen.queryByText("Searching community…")).toBeNull();
  await h.user.keyboard("Example ");
  expect(h.input()).toHaveValue("@Mira Example ");
  expect(h.recipients()).toHaveLength(1);
  expect(h.people).toHaveBeenCalledOnce();
});

it("returns a pending chip to prose when the typed words changed under a composition before it could extend", async () => {
  const h = mountDirectoryMention();
  await h.holdMira();
  await h.user.keyboard("Example hi");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  act(() => fireEvent.compositionStart(h.input()));
  await h.release({ people: [mira], hasMore: false });
  // The extension is held until the composition ends.
  expect(h.chip("mira")).toHaveAttribute("aria-busy", "true");
  const after = h.input().querySelector("[data-source]")?.nextSibling;
  if (!(after instanceof Text)) throw new Error("No text after the chip");
  await act(async () => {
    // The IME commits a different word and ends the composition in one task.
    after.nodeValue = " Exemplar hi";
    fireEvent.compositionEnd(h.input());
  });
  await waitFor(() => expect(h.chip("mira")).toBeNull());
  expect(h.input()).toHaveValue("@mira Exemplar hi");
  expect(h.input().querySelector("[data-source]")).toBeNull();
  expect(
    screen.queryByRole("region", { name: "Explicit mentions" }),
  ).toBeNull();
});

it("a send while a chip is pending waits through its extension, then sends the outside recipient as a reference", async () => {
  const h = mountDirectoryMention();
  await h.holdMira();
  await h.user.keyboard("Example hi");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  h.submit();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled(),
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  await h.release({ people: [mira], hasMore: false });
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Mira Example hi",
    [],
  ]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([mira.pubkey]);
});

it("a send while a chip is pending says its name could not be confirmed when the search finds namesakes", async () => {
  const h = mountDirectoryMention();
  await h.holdMira();
  await h.user.keyboard("hi");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  h.submit();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled(),
  );
  await h.release({
    people: [
      { pubkey: "c".repeat(64), name: "Mira" },
      { pubkey: "d".repeat(64), name: "Mira" },
    ],
    hasMore: false,
  });
  // Two people answer to the name, so neither is tagged, and the notice does
  // not claim the name matched no one.
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(
      "@mira could not be confirmed as one person or agent. Send again to send it as text.",
    ),
  );
  expect(h.chip("mira")).toBeNull();
  expect(h.input()).toHaveValue("@mira hi");
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("returns a chip to prose at the resolver's bound when the longer name it extended into never settles, and keeps the draft for a second send", async () => {
  // A scripted provider whose chained resolve does I/O that never answers:
  // the host holds it to the bound the first resolution gets.
  const h = mountPendingMention();
  const outcome = deferred<CompletionResolution>();
  const chained = vi.fn<CompletionPending["resolve"]>(
    () => new Promise<never>(() => {}),
  );
  expect(h.hold("mira", outcome.promise)).toBe(false);
  await h.user.keyboard("Example hi");
  expect(h.input()).toHaveValue("@mira Example hi");
  h.submit();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled(),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () =>
      outcome.resolve({
        continued: [{ name: "Mira Example", resolve: chained }],
      }),
    );
    expect(h.chip("mira Example")).toHaveAttribute("aria-busy", "true");
    expect(chained).toHaveBeenCalledOnce();
    expect(h.messages.send).not.toHaveBeenCalled();
    await act(async () =>
      vi.advanceTimersByTime(MENTION_RESOLVE_TIMEOUT_MS - 1),
    );
    expect(h.chip("mira Example")).toHaveAttribute("aria-busy", "true");
    expect(h.messages.send).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    // The chip returned to prose; the waiting send keeps the draft and says
    // which name it is, under the name the chip had when it settled.
    expect(h.chip("mira Example")).toBeNull();
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "@mira Example could not be confirmed as one person or agent. Send again to send it as text.",
    );
    expect(h.input()).toHaveValue("@mira Example hi");
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  } finally {
    vi.useRealTimers();
  }
  h.submit();
  await waitFor(() =>
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      "@mira Example hi",
      [],
      [],
    ),
  );
  expect(h.input()).toHaveValue("");
});

it("returns a chip to prose at the bound when a provider's first resolution never settles, and keeps the draft for a second send", async () => {
  // The contract does not ask a provider to time its resolution; the host
  // holds the first link to the same bound as each longer name.
  const h = mountPendingMention();
  // The bound starts with the resolution, so the clock is faked before Space.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect(h.hold("mira", new Promise<never>(() => {}))).toBe(false);
    expect(h.resolve).toHaveBeenCalledOnce();
    const signal = h.resolve.mock.calls[0]?.[0];
    // Whether the chip was still pending when the provider was told to stop:
    // the bound aborts it, not the chip leaving the draft afterwards.
    let pendingAtAbort: boolean | undefined;
    signal?.addEventListener("abort", () => {
      pendingAtAbort = h.chip("mira") !== null;
    });
    expect(h.chip("mira")).toHaveAttribute("aria-busy", "true");
    await act(async () => h.submit());
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    await act(async () =>
      vi.advanceTimersByTime(MENTION_RESOLVE_TIMEOUT_MS - 1),
    );
    expect(h.chip("mira")).toHaveAttribute("aria-busy", "true");
    expect(signal?.aborted).toBe(false);
    expect(h.messages.send).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    // The bound told the provider's in-flight work to stop, the chip returned
    // to prose, and the waiting send kept the draft with a notice.
    expect(pendingAtAbort).toBe(true);
    expect(h.chip("mira")).toBeNull();
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "@mira could not be confirmed as one person or agent. Send again to send it as text.",
    );
    expect(h.input()).toHaveValue("@mira ");
  } finally {
    vi.useRealTimers();
  }
  h.submit();
  await waitFor(() =>
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      "@mira ",
      [],
      [],
    ),
  );
  expect(h.input()).toHaveValue("");
});

it("removing a pending chip before the bound aborts the provider's signal and leaves no bound timer behind", async () => {
  // A provider that ignores abort must not keep the host's 8 s timer alive
  // after the chip left: the bound is cleared with the chip's signal.
  const h = mountPendingMention();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const timers = vi.getTimerCount();
    expect(h.hold("honey", new Promise<never>(() => {}))).toBe(false);
    const signal = h.resolve.mock.calls[0]?.[0];
    expect(signal?.aborted).toBe(false);
    // Let the 300 ms draft save finish. Only the mention bound remains.
    act(() => vi.advanceTimersByTime(300));
    expect(vi.getTimerCount()).toBe(timers + 1);
    act(() => h.input().undo(false));
    expect(h.input()).toHaveValue("@honey");
    expect(h.chip("honey")).toBeNull();
    expect(signal?.aborted).toBe(true);
    // Undo starts another draft save. The mention bound is already gone.
    act(() => vi.advanceTimersByTime(300));
    expect(vi.getTimerCount()).toBe(timers);
  } finally {
    vi.useRealTimers();
  }
});

it("undo after an extended chip settled first removes the words typed after it, then leaves the typed `@mira`", async () => {
  const h = mountDirectoryMention();
  await h.holdMira();
  await h.user.keyboard("Example hi");
  await waitFor(() => expect(h.people).toHaveBeenCalled());
  await h.release({ people: [mira], hasMore: false });
  await waitFor(() => expect(h.input()).toHaveValue("@Mira Example hi"));
  act(() => h.input().undo(false));
  expect(h.input()).toHaveValue("@Mira Example");
  expect(h.recipients()).toHaveLength(1);
  act(() => h.input().undo(false));
  expect(h.input()).toHaveValue("@mira");
  expect(h.chip("mira")).toBeNull();
  expect(
    screen.queryByRole("region", { name: "Explicit mentions" }),
  ).toBeNull();
});

it("returns a pending mention to prose when its resolution is not a well-formed recipient", async () => {
  // The resolution is a provider's answer: the same shape check a picked
  // mention gets, so a name-less object never becomes an `@undefined` chip.
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const outcome = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", outcome.promise);
    await act(async () =>
      outcome.resolve({
        pubkey: first.pubkey,
        name: undefined,
      } as unknown as MentionRecipient),
    );
    expect(h.input()).toHaveValue("@honey ");
    expect(h.chip("honey")).toBeNull();
    expect(h.input().querySelector("[data-source]")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Explicit mentions" }),
    ).toBeNull();
  } finally {
    outcome.resolve(null);
  }
});

/** `@honey ` held, Send pressed while it is pending. */
async function sendWhilePending(
  options: Partial<MessageComposerProps> = {},
  prepare?: (h: ReturnType<typeof mountPendingMention>) => void,
) {
  const h = mountPendingMention(options);
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const outcome = deferred<MentionRecipient | null>();
  h.hold("honey", outcome.promise);
  prepare?.(h);
  h.submit();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled(),
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  return { ...h, outcome };
}

it.each([
  { recipient: first, waitsForChoices: false, label: "the same recipient" },
  { recipient: second, waitsForChoices: true, label: "a different recipient" },
])(
  "captures coherent Solo choices after a pending mention resolves to $label across a storage update",
  async ({ recipient, waitsForChoices }) => {
    const key = "solo:model-picks:solo:new-draft";
    const initial = {
      [recipient.pubkey]: { model: "deep", type: "test/agent" },
    };
    const newer = { [recipient.pubkey]: { model: "fast", type: "test/agent" } };
    writeView("scope", key, initial);
    const submit = vi.fn();
    const h = mountPendingMention(
      {
        ownSoloConversation: true,
        defaultMention: first,
        requireMention: true,
        submission: {
          draftKey: "solo:new-draft",
          modelPicksKey: key,
          locked: false,
          disabled: false,
          submit,
        },
      },
      sessionAgents(
        "channel",
        [
          { id: "fast", label: "Fast", efforts: [] },
          { id: "deep", label: "Deep", efforts: [] },
        ],
        [first.pubkey, second.pubkey],
      ),
    );
    h.setLibrary([first, second]);
    h.setProfiles(
      new Map(
        [first, second].map(({ pubkey }) => [
          pubkey,
          { name: "Honey", isAgent: true },
        ]),
      ),
    );
    await choicesLoaded();
    const outcome = deferred<MentionRecipient | null>();
    try {
      h.hold("honey", outcome.promise);
      h.submit();
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Send message" }),
        ).toBeDisabled(),
      );
      expect(submit).not.toHaveBeenCalled();
      act(() => writeView("scope", key, newer));
      await choicesLoaded();
    } finally {
      await act(async () => outcome.resolve(recipient));
    }
    if (waitsForChoices) {
      expect(submit).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Saved model and effort choices are still loading. Try sending again shortly.",
      );
      expect(h.input()).toHaveValue("@Honey ");
      expect(readView("scope", key, null)).toEqual(newer);
      h.submit();
    }
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]?.slice(3)).toEqual([
      { [recipient.pubkey]: { model: "fast" } },
      newer,
      await modelStorage.transactModelPicks("scope", [key], (tx) =>
        tx.version(key),
      ),
    ]);
  },
);

it.each([
  { sticky: true, label: "saved choices in a shared Solo chat" },
  { sticky: false, label: "consumed next-run choices in a channel" },
])("invalidates unmounted picker state for $label", async ({ sticky }) => {
  setRememberAgentsPreference(false);
  const h = mountPendingMention(
    sticky
      ? {
          ownSoloConversation: true,
          soloConversation: true,
          requireMention: true,
        }
      : {},
    sessionAgents("channel", [
      { id: "fast", label: "Fast", efforts: [] },
      {
        id: "deep",
        label: "Deep",
        efforts: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
    ]),
  );
  if (sticky)
    Object.assign(h.session, {
      channels: { ...h.session.channels, list: () => soloList },
      channelWrites: {
        refreshMembership: vi.fn(async () => soloList.channels[0]),
        addAgents: vi.fn(async () => {}),
      },
    });
  h.setLibrary([first]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Sam" }],
    ]),
  );
  h.fill("question");
  act(() => h.input().replaceRecipients([first]));
  await h.user.click(
    await screen.findByRole("button", { name: /Model.*effort/ }),
  );
  const context = sticky ? "Honey in this chat" : "Honey's next run";
  await h.user.click(
    screen.getByRole("button", {
      name: `Model for ${context}`,
    }),
  );
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  const effort = await screen.findByLabelText(`Effort for ${context}`);
  effort.focus();
  await h.user.keyboard("{End}{Escape}");
  await choicesLoaded();
  if (sticky) {
    act(() => h.input().removeRecipient(first.pubkey));
    h.fill("question");
    expect(h.input()).toHaveValue("question");
  } else {
    h.submit();
    await waitFor(() => expect(h.input()).toHaveValue(""));
    expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
      [first.pubkey]: { model: "deep", effort: "high" },
    });
  }
  expect(screen.queryByRole("button", { name: /Model.*effort/ })).toBeNull();
  const outcome = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", outcome.promise);
    h.submit();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeDisabled(),
    );
  } finally {
    await act(async () => outcome.resolve(first));
  }
  if (sticky) {
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Saved model and effort choices are still loading. Try sending again shortly.",
    );
    expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
      [first.pubkey]: { model: "deep", effort: "high", type: "test/agent" },
    });
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
      [first.pubkey]: { model: "deep", effort: "high" },
    });
  } else {
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(2));
    expect(h.messages.send).toHaveBeenLastCalledWith(
      "channel",
      "@Honey ",
      [first.pubkey],
      [],
    );
  }
});

it("sending while a mention is pending waits for it, then sends the recipient", async () => {
  const h = await sendWhilePending();
  await act(async () => h.outcome.resolve(first));
  await waitFor(() =>
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      "@Honey ",
      [first.pubkey],
      [],
    ),
  );
});

it("sending while a mention is pending keeps the draft when it returns to prose, and the next send sends the text", async () => {
  const h = await sendWhilePending();
  await act(async () => h.outcome.resolve(null));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "@honey could not be confirmed as one person or agent. Send again to send it as text.",
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue("@honey ");
  expect(h.chip("honey")).toBeNull();
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  h.submit();
  await waitFor(() =>
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      "@honey ",
      [],
      [],
    ),
  );
  expect(h.input()).toHaveValue("");
  expect(screen.queryByRole("alert")).toBeNull();
});

// The resolver found a recipient, but the host would not tag it: the alert
// says why, not that the name matched no one.
it.each([
  {
    refusal: "32 recipients are already tagged",
    resolution: first,
    prepare: (h: ReturnType<typeof mountPendingMention>) =>
      act(() => {
        h.input().insertText(
          "",
          Array.from({ length: 32 }, () => second),
        );
      }),
    alert:
      "@honey could not be tagged: a message can tag at most 32 recipients. Send again to send it as text.",
  },
  {
    refusal: "the recipient is not admitted here",
    resolution: { pubkey: "e".repeat(64), name: "Eve" },
    // The destination became a Solo chat meanwhile: outsiders are not admitted.
    prepare: (h: ReturnType<typeof mountPendingMention>) =>
      Object.assign(h.session, {
        channels: { list: () => soloList, subscribeList: () => () => {} },
      }),
    alert: "@honey could not be tagged here. Send again to send it as text.",
  },
  {
    refusal: "its current name would overrun the length limit",
    resolution: { pubkey: first.pubkey, name: "H".repeat(16000) },
    prepare: undefined,
    alert:
      "@honey could not be tagged: the message would be too long. Send again to send it as text.",
  },
])(
  "sending while a mention is pending says why when it resolves but $refusal",
  async ({ resolution, prepare, alert }) => {
    const h = await sendWhilePending({}, prepare);
    await act(async () => h.outcome.resolve(resolution));
    expect(screen.getByRole("alert")).toHaveTextContent(alert);
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(h.input().value).toMatch(/^@honey /);
    expect(h.chip("honey")).toBeNull();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  },
);

it("sending while two mentions are pending says why each was not tagged", async () => {
  const h = mountPendingMention();
  const unmatched = deferred<MentionRecipient | null>();
  const long = deferred<MentionRecipient | null>();
  h.hold("honey", unmatched.promise);
  act(() => {
    h.input().insertText("@eve");
  });
  h.resolve.mockImplementation(() => long.promise);
  act(() => {
    h.publish()({
      items: [],
      spacePending: { name: "eve", resolve: h.resolve },
    });
  });
  fireEvent.keyDown(h.input(), { key: " " });
  expect(h.chip("eve")).not.toBeNull();
  h.submit();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled(),
  );
  await act(async () => {
    unmatched.resolve(null);
    long.resolve({ pubkey: first.pubkey, name: "H".repeat(16000) });
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "@honey could not be confirmed as one person or agent. @eve could not be tagged: the message would be too long. Send again to send them as text.",
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue("@honey @eve ");
});

it("sending while a mention is pending asks for a recipient when it returns to prose and one is required", async () => {
  const h = await sendWhilePending({ requireMention: true });
  await act(async () => h.outcome.resolve(null));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "@honey could not be confirmed as one person or agent. Tag a person or agent to send.",
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue("@honey ");
  // Untagged: Send stays focusable so its tooltip can say why.
  expect(screen.getByRole("button", { name: "Send message" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
});

it("decides a settled outside agent like a chosen one", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  const list = {
    status: "ready",
    channels: [
      { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
    ],
  };
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add: vi.fn() },
  });
  const outcome = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", outcome.promise);
    await act(async () => outcome.resolve(first));
    expect(h.input()).toHaveValue("@Honey ");
    // A profile's own agent flag is not the viewer's agent: it is decided
    // like a person, and stays a reference unless switched on.
    expect(addSwitch("Honey")).not.toBeChecked();
    h.submit();
    await act(async () => {});
    expect(h.messages.send).toHaveBeenCalledOnce();
    expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
      "channel",
      "@Honey ",
      [],
    ]);
    expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
  } finally {
    outcome.resolve(null);
  }
});

it("keeps the resolver of a chip removed as its resolution landed, so redo settles it", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const landed = deferred<MentionRecipient | null>();
  const restarted = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", landed.promise);
    // The resolution lands in the same tick as the undo removing its chip,
    // before the commit whose effect would have aborted it: nothing to settle.
    await act(async () => {
      landed.resolve(first);
      h.input().undo(false);
    });
    expect(h.input()).toHaveValue("@honey");
    expect(h.resolve).toHaveBeenCalledOnce();
    h.resolve.mockImplementation(() => restarted.promise);
    act(() => h.input().undo(true));
    expect(h.input()).toHaveValue("@honey ");
    expect(h.chip("honey")).toBeInTheDocument();
    expect(h.resolve).toHaveBeenCalledTimes(2);
    await act(async () => restarted.resolve(first));
    expect(h.input()).toHaveValue("@Honey ");
    expect(h.chip("honey")).toBeNull();
  } finally {
    landed.resolve(null);
    restarted.resolve(null);
  }
});

it("holds Space as pending when the publication withdrew the displayed exact match as undecided", async () => {
  const h = mountPendingMention();
  const outcome = deferred<MentionRecipient | null>();
  h.resolve.mockImplementation(() => outcome.promise);
  try {
    h.fill("@honey");
    const publish = h.publish();
    act(() => {
      publish({
        items: [{ id: first.pubkey, label: "Honey", edit: { mention: first } }],
        spaceId: first.pubkey,
      });
    });
    expect(screen.getByRole("option", { name: "Honey" })).toBeVisible();
    act(() => {
      // The display is not overruled by another recipient; the decision is
      // deferred to the resolver under the full rule.
      publish({
        items: [],
        spacePending: { name: "honey", resolve: h.resolve },
      });
      expect(fireEvent.keyDown(h.input(), { key: " " })).toBe(false);
    });
    expect(h.input()).toHaveValue("@honey ");
    expect(h.chip("honey")).toHaveAttribute("aria-busy", "true");
    expect(h.resolve).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("region", { name: "Explicit mentions" }),
    ).toBeNull();
    await act(async () => outcome.resolve(first));
    expect(h.input()).toHaveValue("@Honey ");
  } finally {
    outcome.resolve(null);
  }
});

it("waits for a settle held through a composition before sending, then sends and remembers the recipient", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const outcome = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", outcome.promise);
    act(() => fireEvent.compositionStart(h.input()));
    await act(async () => outcome.resolve(first));
    expect(h.chip("honey")).toHaveAttribute("aria-busy", "true");
    // Send clicked under the composition: Mac WebKit leaves focus in the
    // editor, so the IME has not committed and the chip is still pending.
    h.submit();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeDisabled(),
    );
    expect(h.messages.send).not.toHaveBeenCalled();
    await act(async () => fireEvent.compositionEnd(h.input()));
    await waitFor(() =>
      expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
        "channel",
        "@Honey ",
        [first.pubkey],
        [],
      ),
    );
    expect([...(mentionHistory(h.session, "channel")?.keys() ?? [])]).toContain(
      first.pubkey,
    );
  } finally {
    outcome.resolve(null);
  }
});

it("settles a resolution landing after the composition ended under a send, and sends the recipient", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const outcome = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", outcome.promise);
    act(() => fireEvent.compositionStart(h.input()));
    h.submit();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeDisabled(),
    );
    // The IME commits while the send has the editor read-only: ProseMirror
    // skips its own compositionend there and keeps its `composing` flag, so
    // only the React flag says the composition is over. The resolution lands
    // after that, and nothing else will come to replay a held settle.
    await act(async () => fireEvent.compositionEnd(h.input()));
    expect(h.chip("honey")).toHaveAttribute("aria-busy", "true");
    expect(h.messages.send).not.toHaveBeenCalled();
    await act(async () => outcome.resolve(first));
    await waitFor(() =>
      expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
        "channel",
        "@Honey ",
        [first.pubkey],
        [],
      ),
    );
    expect(h.chip("honey")).toBeNull();
  } finally {
    outcome.resolve(null);
  }
});

it("keeps the resolver of a chip gone when its held settle replays, and settles nothing", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const held = deferred<MentionRecipient | null>();
  const restarted = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", held.promise);
    act(() => fireEvent.compositionStart(h.input()));
    await act(async () => held.resolve(first));
    expect(h.chip("honey")).toHaveAttribute("aria-busy", "true");
    await act(async () => {
      h.input().querySelector("[data-source]")?.remove();
    });
    expect(h.chip("honey")).toBeNull();
    h.resolve.mockImplementation(() => restarted.promise);
    await act(async () => fireEvent.compositionEnd(h.input()));
    expect(h.input().querySelector("[data-source]")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Explicit mentions" }),
    ).toBeNull();
    expect(h.resolve).toHaveBeenCalledOnce();
    // Undo restores the chip under the same id, and its kept resolver starts again.
    act(() => h.input().undo(false));
    expect(h.chip("honey")).toBeInTheDocument();
    expect(h.resolve).toHaveBeenCalledTimes(2);
    await act(async () => restarted.resolve(first));
    expect(h.input()).toHaveValue("@Honey ");
    expect(h.chip("honey")).toBeNull();
  } finally {
    held.resolve(null);
    restarted.resolve(null);
  }
});

it("returns a pending chip to its typed query when a name character follows it, so its resolution tags no one", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const outcome = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", outcome.promise);
    const signal = h.resolve.mock.calls[0]?.[0];
    const queries = h.queries();
    await h.user.keyboard("{Backspace}suckle");
    expect(h.input()).toHaveValue("@honeysuckle");
    expect(h.chip("honey")).toBeNull();
    expect(h.input().querySelector("[data-source]")).toBeNull();
    expect(signal?.aborted).toBe(true);
    // The chooser reopens over the whole word.
    expect(h.queries()).toBeGreaterThan(queries);
    await act(async () => outcome.resolve(first));
    expect(h.input()).toHaveValue("@honeysuckle");
    expect(
      screen.queryByRole("region", { name: "Explicit mentions" }),
    ).toBeNull();
    h.submit();
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      "@honeysuckle",
      [],
      [],
    );
  } finally {
    outcome.resolve(null);
  }
});
it("removing a pending chip abandons its resolution, and redo starts it again", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const abandoned = deferred<MentionRecipient | null>();
  const restarted = deferred<MentionRecipient | null>();
  try {
    h.hold("honey", abandoned.promise);
    const signal = h.resolve.mock.calls[0]?.[0];
    act(() => h.input().undo(false));
    expect(h.input()).toHaveValue("@honey");
    expect(signal?.aborted).toBe(true);
    h.resolve.mockImplementation(() => restarted.promise);
    act(() => h.input().undo(true));
    expect(h.input()).toHaveValue("@honey ");
    expect(h.chip("honey")).toBeInTheDocument();
    expect(h.resolve).toHaveBeenCalledTimes(2);
    expect(h.resolve.mock.calls[1]?.[0]?.aborted).toBe(false);
    // The abandoned resolution settling late changes nothing.
    await act(async () => abandoned.resolve(second));
    expect(h.input()).toHaveValue("@honey ");
    expect(h.chip("honey")).toBeInTheDocument();
    await act(async () => restarted.resolve(first));
    expect(h.input()).toHaveValue("@Honey ");
    expect(h.chip("honey")).toBeNull();
  } finally {
    abandoned.resolve(null);
    restarted.resolve(null);
  }
});
