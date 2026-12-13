// Shared fixtures for the MessageComposer test files. Importing this
// module also installs the DOM fixture and the beforeEach/afterEach
// hooks every composer test file relies on.
import "@testing-library/jest-dom/vitest";
import { composerDOMFixture } from "./composer-testing";
import { bindNames } from "../identity-names/service";
import { createAgentDirectory } from "../identity-names/testing";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useLayoutEffect } from "react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerCompletion,
  ComposerCompletionProps,
  ComposerTool,
  ComposerToolProps,
  CompletionPending,
  CompletionResolution,
  CompletionResult,
  InlineRenderer,
} from "../conversation/contracts";
import { bundledContribution } from "../../plugins/provenance";
import { mentionQuery } from "../../bundled/mentions/mention-query";
import type { MentionRecipient } from "./mention-draft";
import type { AgentLibrarySnapshot } from "../agents/library";
import { createAgentChoices } from "../agents/choices";
import type { LocalAgents } from "../agents/local";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import type { OutgoingEvent } from "../relay/outbox";
import { ConversationPresentation } from "../conversation/ConversationPresentation";
import { AgentsContext } from "../agents/react";
import type { Agents } from "../agents/service";
import { MessageComposer, type MessageComposerProps } from "./MessageComposer";
import { FixedDirectMessage } from "./mention-admission";
import { ThreadPanel } from "./ThreadPanel";
import {
  ClaimMainDraft,
  HeldReplies,
  MainComposer,
  ReplyHold,
  StillHeld,
  useReplyHold,
} from "./reply-hold";
import { attachmentDraft } from "./attachment-draft";
import { createRelaySession, type RelaySession } from "../relay/session";
import {
  keypair,
  metadata,
  roster,
  signed,
  threadWindowQuery,
} from "../relay/testing";
import type { EventTemplate } from "nostr-tools";
import type { RelayEvent } from "../relay/events";
import type { ChannelMessage, Profile } from "../relay/contracts";
import { withHumanMentionSelection } from "./mention-draft";
import { emojiMatches, type CustomEmoji } from "../relay/emoji";
import { CustomEmoji as CustomEmojiImage } from "../../bundled/emoji/CustomEmoji";
import type { EmojiSnapshot } from "../relay/emoji-directory";
import type { ComposerInputElement } from "./composer-dom";
import { forgetSoloModelPicks } from "./solo-model-picks";
import { entityHref } from "../repos/routes";
import { MENTION_END_KEYS } from "./mention-draft";

composerDOMFixture();

export const owners: ReturnType<typeof createRelaySession>[] = [];

export const first = { pubkey: "a".repeat(64), name: "Honey" };
export const noArchives = Object.freeze({
  status: "ready" as const,
  archived: [],
});
export const firstArchived = Object.freeze({
  status: "ready" as const,
  archived: [first.pubkey],
});
export const second = { pubkey: "b".repeat(64), name: "Honey" };
/** The mounted channel listed as a Solo chat. */
export const soloList = {
  status: "ready" as const,
  channels: [
    {
      id: "channel",
      channelType: "solo" as const,
      members: [first.pubkey, second.pubkey],
    },
  ],
};
/** What every send saves for its key; remembered agents are not a draft. */
export const emptied = { text: "", recipients: [] };
/** The message the fixture send ("channel-id") started, as ThreadPanel supplies
 * the viewer's latest message in that thread. */
export const startedSeed = (mentions: readonly string[]) =>
  editableMessage({ id: "channel-id", mentions });
export const resourceOwner = "c".repeat(64);
export const resourceRoute = {
  type: "issue",
  owner: resourceOwner,
  dtag: "game",
  id: "d".repeat(64),
} as const;
export const resource = { uri: entityHref(resourceRoute), label: "Fix login" };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetSoloModelPicks();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (
        _name: string,
        options: unknown,
        callback?: (lock: unknown) => unknown,
      ) => (callback ? callback({}) : (options as () => unknown)()),
    },
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  for (const owner of owners.splice(0)) owner.dispose();
  Reflect.deleteProperty(navigator, "locks");
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
});

export const localAgent = {
  pubkey: "ab".repeat(32),
  name: "Fixture agent",
  relayUrl: "wss://relay.example.test",
  owner: "d".repeat(64),
};

export async function choicesLoaded() {
  await waitFor(() =>
    expect(
      screen
        .getByRole("form")
        .querySelector('.buzz-loading-region[aria-busy="true"]'),
    ).toBeNull(),
  );
}

export function fillComposer(field: ComposerInputElement, text: string) {
  act(() => {
    field.focus();
    field.value = text;
    field.setSelectionRange(text.length, text.length);
  });
  fireEvent.input(field);
  fireEvent(document, new Event("selectionchange"));
}

/** Saves a typed draft, as a pause in typing does, with focus in the editor. */
export function saveInFocus(field: HTMLElement) {
  act(() => {
    field.blur();
    field.focus();
  });
}

// Runs in the layout effect of the composer's next sibling: in the commit
// that mounts the composer, before its passive effects.
let onComposerCommit: (() => void) | undefined;
export function setOnComposerCommit(next: (() => void) | undefined) {
  onComposerCommit = next;
}
export function ComposerCommit() {
  useLayoutEffect(() => onComposerCommit?.());
  return null;
}
// StrictMode's simulated effect remount aborts a send made in that commit.
let composerStrictMode = true;
export function setComposerStrictMode(on: boolean) {
  composerStrictMode = on;
}

export function mount(
  options: Partial<MessageComposerProps> = {},
  control?: LocalAgents,
  viewer?: string,
  agents?: Agents,
  task?: ChannelMessage,
) {
  let commands: ComposerToolProps;
  const completionRequests: ComposerCompletionProps["publish"][] = [];
  function Completion({ publish }: ComposerCompletionProps) {
    useLayoutEffect(() => {
      completionRequests.push(publish);
    }, [publish]);
    return null;
  }
  const completionListeners = new Set<() => void>();
  const completion = (revision: string): Contribution<ComposerCompletion> => ({
    id: "delayed",
    key: "test/delayed",
    pluginId: "test",
    revision,
    title: "Delayed",
    match: ({ text, start }) =>
      text.startsWith("!") && start > 0
        ? { start: 0, end: start, query: text.slice(1, start) }
        : null,
    component: Completion,
  });
  let completions: readonly Contribution<ComposerCompletion>[] = [
    completion("1"),
  ];
  function Tool(props: ComposerToolProps) {
    useLayoutEffect(() => {
      commands = props;
    });
    // What a nested composer the tool opens would read.
    const hold = useReplyHold();
    return (
      <>
        <span
          hidden
          data-testid="tool-hold"
          data-held={hold.held}
          data-draft={hold.draftKey}
          data-release={hold.release}
        />
        <button type="button" onClick={() => props.insertMention(first)}>
          First Honey
        </button>
        <button type="button" onClick={() => props.insertMention(second)}>
          Second Honey
        </button>
        {props.audience && (
          // Stands in for the picker's pill: same name, same audience contract.
          <output
            aria-label={`Sending to ${props.audience.recipients
              .map((person) => person.name)
              .join(", ")}. Change agents`}
          />
        )}
      </>
    );
  }
  const tools: readonly Contribution<ComposerTool>[] = [
    {
      id: "fixture",
      key: "test/fixture",
      pluginId: "test",
      revision: "1",
      title: "Fixture tools",
      component: Tool,
    },
  ];
  const emojiListeners = new Set<() => void>();
  let emoji: Pick<EmojiSnapshot, "status" | "entries"> = {
    status: "ready",
    entries: [],
  };
  const outboxListeners = new Set<() => void>();
  let pending: readonly OutgoingEvent[] = [];
  let rows: readonly ChannelMessage[] = [];
  let history: "idle" | "loading" | "ready" = "ready";
  const rowListeners = new Set<() => void>();
  const setPending = (next: readonly OutgoingEvent[]) => {
    pending = next;
    for (const listener of outboxListeners) listener();
  };
  const messages = {
    edit: vi.fn<RelaySession["messages"]["edit"]>((id, content) => {
      setPending([
        {
          event: {
            id: "edit-id",
            kind: 40003,
            pubkey: first.pubkey,
            created_at: 100,
            content,
            tags: [
              ["h", "channel"],
              ["e", id],
            ],
          },
          delivery: "sending",
        },
      ]);
      return "edit-id";
    }),
    send: vi.fn<RelaySession["messages"]["send"]>(() => "channel-id"),
    reply: vi.fn<RelaySession["messages"]["reply"]>(() => "reply-id"),
  };
  const typing: ReturnType<RelaySession["typing"]["snapshot"]> = [];
  let profiles: ReadonlyMap<string, Profile> = new Map();
  const profileListeners = new Set<() => void>();
  const libraryListeners = new Set<() => void>();
  let library: AgentLibrarySnapshot = {
    status: "ready",
    identities: [],
    definitions: [],
  };
  const channelList = {
    status: "ready" as const,
    channels: [{ id: "channel", members: [first.pubkey, second.pubkey] }],
  };
  const rawSession = {
    // Full-session fixture; the detached editor intentionally omits this capability.
    unread: undefined,
    viewer,
    messages,
    // No DM additions unless a test grants them.
    directMessages: {},
    typing: { snapshot: () => typing, subscribe: () => () => {} },
    profiles: {
      verifiedAuthority: () => undefined,
      verifiedEvidence: () => ({
        authority: undefined,
        checked: new Set<string>(),
      }),
      snapshot: () => profiles,
      subscribe(listener: () => void) {
        profileListeners.add(listener);
        return () => {
          profileListeners.delete(listener);
        };
      },
      ensure: vi.fn(async () => {}),
    },
    agentLibrary: {
      snapshot: () => library,
      subscribe(listener: () => void) {
        libraryListeners.add(listener);
        return () => libraryListeners.delete(listener);
      },
      refresh: vi.fn(async () => {}),
      retain: () => () => {},
    },
    emoji: {
      snapshot: () => emoji,
      subscribe(listener: () => void) {
        emojiListeners.add(listener);
        return () => {
          emojiListeners.delete(listener);
        };
      },
      ensure: vi.fn(() => Promise.resolve()),
      refresh: vi.fn(() => Promise.resolve()),
    },
    media: (url: string) => url,
    outbox: {
      observeSend: () => () => {},
      ready: async () => {},
      recovery: async (key: string) =>
        pending.find((item) => item.recovery?.key === key),
      recover: async (
        _id: string,
        _recovery: unknown,
        consume?: () => void,
      ) => {
        consume?.();
      },
      acknowledge: async () => {},
      observeDismiss: () => () => {},
      supports: () => true,
      snapshot: () => pending,
      subscribe(listener: () => void) {
        outboxListeners.add(listener);
        return () => outboxListeners.delete(listener);
      },
      retry: vi.fn((id: string) =>
        setPending(
          pending.map((item) =>
            item.event.id === id
              ? { ...item, delivery: "sending", error: undefined }
              : item,
          ),
        ),
      ),
    },
    channels: {
      window: () => ({ rows, status: history }),
      subscribeWindow(_id: string, listener: () => void) {
        rowListeners.add(listener);
        return () => rowListeners.delete(listener);
      },
      list: () => channelList,
      subscribeList: () => () => {},
    },
  } as unknown as RelaySession;
  const session = {
    ...rawSession,
    names: bindNames(rawSession, {
      snapshot: () => [createAgentDirectory()],
      subscribe: () => () => {},
    }),
  };
  const onSend = vi.fn();
  const inline: readonly Contribution<InlineRenderer>[] = [
    {
      id: "emoji",
      key: "test/emoji",
      pluginId: "test",
      revision: "1",
      title: "Emoji",
      matches: ({ text, message }) => [
        ...emojiMatches(text, message.emoji ?? []),
      ],
      component: ({ text, content, media }) => {
        const entry = content.message.emoji?.find(
          (entry) => `:${entry.shortcode}:` === text.toLowerCase(),
        );
        return entry ? <CustomEmojiImage emoji={entry} media={media} /> : text;
      },
    },
  ];
  let props: Omit<MessageComposerProps, "session"> & { session: RelaySession } =
    {
      session,
      onSend,
      scope: "scope",
      channelId: "channel",
      channelName: "General",
      extensions: {
        tools: { snapshot: () => tools, subscribe: () => () => {} },
        inline: { snapshot: () => inline, subscribe: () => () => {} },
        completions: {
          snapshot: () => completions,
          subscribe(listener) {
            completionListeners.add(listener);
            return () => completionListeners.delete(listener);
          },
        },
      },
      ...options,
    } as Omit<MessageComposerProps, "session"> & { session: RelaySession };
  const bindChoices = () => {
    const library = props.session.agentLibrary;
    props = {
      ...props,
      session: {
        ...props.session,
        scope: props.scope,
        agentChoices: createAgentChoices({
          scope: props.scope,
          library: { ...library, retain: () => () => {} },
          native: control,
          signal: new AbortController().signal,
        }),
      },
    };
  };
  bindChoices();
  let presented = true;
  let fixed: string | undefined;
  // A page workspace that holds replies, once a test sets it.
  let held: boolean | undefined;
  // Whether the reader has shown this composer is the target's.
  let known = true;
  // A page workspace's composerDefault, once a test sets it.
  let workspaceDefault: string | undefined;
  const holding = (node: ReactNode) =>
    held === undefined && workspaceDefault === undefined ? (
      node
    ) : (
      <ReplyHold
        id="page-task"
        held={!!held}
        target={`${props.channelId}:${props.threadRootId ?? ""}`}
        session={props.session}
        channelId={props.channelId}
        composerDefault={workspaceDefault}
      >
        <HeldReplies>
          <ClaimMainDraft>
            <MainComposer known={known}>{node}</MainComposer>
          </ClaimMainDraft>
        </HeldReplies>
      </ReplyHold>
    );
  const tree = () => (
    <AgentsContext.Provider value={agents}>
      <FixedDirectMessage value={fixed}>
        <ConversationPresentation value={presented}>
          <div hidden={!presented} inert={!presented}>
            {task ? (
              <ThreadPanel
                session={{
                  ...props.session,
                  unread: {
                    subscribe: () => () => {},
                    snapshot: () => undefined,
                    attention: () => ({ unread: false }),
                    threadReadThrough: () => 0,
                  } as unknown as RelaySession["unread"],
                  thread: () => {
                    const snapshot = {
                      status: "ready" as const,
                      root: { ...task, id: props.threadRootId ?? task.id },
                      replies: [],
                      canLoadMore: false,
                      limited: false,
                    };
                    return {
                      snapshot: () => snapshot,
                      subscribe: () => () => {},
                      refresh: async () => {},
                      loadMore: async () => {},
                      dispose: () => {},
                    } as unknown as ReturnType<RelaySession["thread"]>;
                  },
                }}
                scope={props.scope}
                channelId={props.channelId}
                channelName={props.channelName}
                messageId={props.threadRootId ?? task.id}
                subthreadId={props.threadRootId ?? task.id}
                extensions={props.extensions}
                onOpenLink={() => false}
                active
              />
            ) : (
              <>
                {holding(<MessageComposer {...props} />)}
                <ComposerCommit />
              </>
            )}
          </div>
        </ConversationPresentation>
      </FixedDirectMessage>
    </AgentsContext.Provider>
  );
  const view = render(tree(), {
    reactStrictMode: composerStrictMode,
  });
  const input = () =>
    within(view.container).getByRole<ComposerInputElement>("textbox");
  return {
    ...view,
    input,
    messages,
    present(active: boolean) {
      presented = active;
      view.rerender(tree());
    },
    /** Show the DM `id` as Bestie does, with its members fixed. */
    fixDirectMessage(id: string) {
      fixed = id;
      view.rerender(tree());
    },
    /** Holds or releases replies, moving the target in the same render. */
    holdReplies(
      next: boolean,
      target: Partial<Pick<MessageComposerProps, "threadRootId">> = {},
    ) {
      held = next;
      props = { ...props, ...target };
      view.rerender(tree());
    },
    /** Shows the composer as a page workspace's main composer whose
     * `composerDefault` is `pubkey`. */
    setWorkspaceDefault(pubkey: string | undefined) {
      workspaceDefault = pubkey;
      view.rerender(tree());
    },
    /** A fresh composer for the same chat, as after navigating away and back.
     * `seeking` mounts it while the reader still looks for the target. */
    remount(seeking = false) {
      known = !seeking;
      view.rerender(<></>);
      view.rerender(tree());
    },
    setRows(next: readonly ChannelMessage[]) {
      act(() => {
        rows = next;
        for (const listener of rowListeners) listener();
      });
    },
    setHistory(next: typeof history) {
      act(() => {
        history = next;
        for (const listener of rowListeners) listener();
      });
    },
    setDelivery(delivery: OutgoingEvent["delivery"]) {
      act(() =>
        setPending(
          pending.map((item) => ({
            ...item,
            delivery,
            error:
              delivery === "failed" ? "Relay rejected this edit" : undefined,
          })),
        ),
      );
    },
    onSend,
    session: props.session,
    emojiListeners,
    user: userEvent.setup(),
    commands: () => commands,
    completionRequests,
    publish(index: number, text = "chosen") {
      const request = completionRequests[index];
      if (!request) throw new Error("No observed completion request");
      const result: CompletionResult = {
        items: [{ id: text, label: text, edit: { text } }],
      };
      let published: ReturnType<ComposerCompletionProps["publish"]> = false;
      act(() => {
        published = request(result);
      });
      return published;
    },
    replaceCompletionProvider(pluginId = "test") {
      act(() => {
        completions = [{ ...completion("2"), pluginId }];
        for (const listener of completionListeners) listener();
      });
    },
    retarget(
      next: Partial<
        Omit<MessageComposerProps, "session"> & { session: RelaySession }
      >,
    ) {
      const changedSession =
        (next.session !== undefined && next.session !== props.session) ||
        (next.scope !== undefined && next.scope !== props.scope);
      props = { ...props, ...next };
      if (changedSession) bindChoices();
      view.rerender(tree());
    },
    setProfiles(next: ReadonlyMap<string, Profile>) {
      act(() => {
        profiles = next;
        for (const listener of profileListeners) listener();
      });
    },
    setLibrary(
      identities: AgentLibrarySnapshot["identities"],
      status: AgentLibrarySnapshot["status"] = "ready",
      error?: string,
    ) {
      act(() => {
        const { error: _previous, ...rest } = library;
        library = { ...rest, identities, status, ...(error ? { error } : {}) };
        for (const listener of libraryListeners) listener();
      });
    },
    setEmoji(
      entries: readonly CustomEmoji[],
      status: EmojiSnapshot["status"] = "ready",
    ) {
      act(() => {
        emoji = { status, entries };
        for (const listener of emojiListeners) listener();
      });
    },
    fill: (text: string) => fillComposer(input(), text),
    submit() {
      fireEvent.submit(within(view.container).getByRole("form"));
    },
  };
}

/** Picks `person` as a trusted click on a chooser does; jsdom's events are
 * never trusted, so a plain test click is a plugin's insertion. */
export const pick = (
  h: { commands(): { insertMention(person: MentionRecipient): unknown } },
  person: MentionRecipient,
) =>
  act(() => {
    withHumanMentionSelection({ isTrusted: true } as Event, () =>
      h.commands().insertMention(person),
    );
  });
/** The strip above the composer naming the draft's outside recipients. */
export const outsideNotice = () =>
  screen.getByRole("group", { name: "People outside this channel" });
export const addSwitch = (name: string) =>
  screen.getByRole("switch", { name: `Add ${name} when I send` });

export function uploadDescriptor(name = "notes.txt") {
  return {
    name,
    url: `https://relay.example.test/media/${"a".repeat(64)}.txt`,
    type: "text/plain",
    size: 5,
    sha256: "a".repeat(64),
  };
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
export function attachmentFile(name = "notes.txt", bytes = "notes") {
  return new File([bytes], name, { type: "text/plain" });
}
export function attachByPaste(target: HTMLElement, file = attachmentFile()) {
  fireEvent.paste(target, {
    clipboardData: {
      items: [{ kind: "file", getAsFile: () => file }],
      getData: () => "",
    },
  });
}

export async function mountUploadComposer(
  options: {
    threadRootId?: string;
    sourceRootId?: string;
    sourceMessages?: boolean;
    sourcePrivacy?: "private" | "dm" | "solo" | "public";
    destination?: string;
    mediaTimeSeconds?: number;
    mediaTargetUrl?: string;
    replyParentId?: string;
    onSend?: MessageComposerProps["onSend"];
    publish?: (event: RelayEvent, signal?: AbortSignal) => Promise<void>;
    emojiRead?: () => Promise<RelayEvent[]>;
    profiles?: readonly RelayEvent[];
    editable?: boolean;
    media?: (url: string) => string | undefined;
    extensions?: MessageComposerProps["extensions"];
    agents?: Agents;
    /** Channel members besides the viewer; only members can be mentioned. */
    members?: readonly string[];
    defaultMention?: MessageComposerProps["defaultMention"];
    requireMention?: boolean;
    /** The channel is a generated huddle room, as a legacy room's metadata shows. */
    huddle?: boolean;
  } = {},
) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const viewer = keypair(),
    relay = keypair();
  const uploadCalls: {
    file: File;
    signal: AbortSignal;
    progress: ((sent: number, total: number) => void) | undefined;
    result: ReturnType<typeof deferred<ReturnType<typeof uploadDescriptor>>>;
  }[] = [];
  const sign = vi.fn(async (template: EventTemplate) =>
    signed(viewer, template),
  );
  const publish = vi.fn(
    options.publish ??
      (async (_event: RelayEvent, _signal?: AbortSignal) => {}),
  );
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      scope: "https://relay.example.test",
      media: options.media ?? ((url) => url),
      uploadAttachment(file, signal, progress) {
        const result = deferred<ReturnType<typeof uploadDescriptor>>();
        uploadCalls.push({ file, signal, progress, result });
        return result.promise;
      },
      async query(filters) {
        const window = threadWindowQuery(
          {
            relay,
            scope: "https://relay.example.test",
            viewer: viewer.pubkey,
          },
          filters,
          publish.mock.calls.map(([event]) => event),
        );
        if (window) return window;
        if (
          options.sourceMessages &&
          filters.some((filter) => filter.ids?.length)
        )
          return publish.mock.calls
            .map(([event]) => event)
            .filter((event) =>
              filters.some((filter) => filter.ids?.includes(event.id)),
            );
        if (filters.some((filter) => filter.kinds?.includes(0)))
          return [...(options.profiles ?? [])];
        if (
          filters.some((filter) => filter.kinds?.includes(30030)) &&
          options.emojiRead
        )
          return options.emojiRead();
        return filters.flatMap((filter) =>
          filter["#d"]?.includes("other")
            ? filter.kinds?.includes(39002)
              ? [roster(relay, "other", other.members, other.time)]
              : [metadata(relay, "other", "Random", other.time)]
            : filter.kinds?.includes(39002)
              ? [
                  roster(
                    relay,
                    "channel",
                    [viewer.pubkey, ...(options.members ?? [])],
                    1700000000,
                  ),
                ]
              : filter.kinds?.includes(39000)
                ? [
                    options.huddle
                      ? metadata(
                          relay,
                          "channel",
                          "huddle-channel",
                          1700000000,
                          [["private"], ["t", "stream"], ["ttl", "3600"]],
                        )
                      : metadata(
                          relay,
                          "channel",
                          "General",
                          1700000000,
                          options.sourcePrivacy === "private"
                            ? [["private"]]
                            : options.sourcePrivacy === "dm"
                              ? [["t", "dm"]]
                              : options.sourcePrivacy === "solo"
                                ? [
                                    ["t", "stream"],
                                    ["t", "buzz.solo"],
                                  ]
                                : [],
                        ),
                  ]
                : [],
        );
      },
      writer: { kinds: options.editable ? [9, 40003, 5] : [9], sign, publish },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  const other = { members: [] as string[], time: 1700000000 };
  /** Changes membership of an unrelated channel; losing it revokes access. */
  const otherMembership = (joined: boolean) => {
    other.members = joined ? [viewer.pubkey] : [];
    other.time++;
    return act(() =>
      owner.session.read([
        { kinds: [39002], "#d": ["other"], limit: 1 },
        { kinds: [39000], "#d": ["other"], limit: 1 },
      ]),
    );
  };
  await act(() =>
    owner.session.read([
      { kinds: [39002], "#d": ["channel"], limit: 1 },
      { kinds: [39000], "#d": ["channel"], limit: 1 },
    ]),
  );
  if (options.destination === "other") await otherMembership(true);
  let destination = options.destination ?? "channel";
  const scope = `https://relay.example.test:${viewer.pubkey}`;
  // A workspace hold around a composer that keeps its own draft.
  let held = false;
  // Another view's composer for the same draft, and whether its workspace holds.
  let twin: boolean | undefined;
  // Work that runs in the commit that holds the composer.
  let onHeld: (() => (() => void) | undefined) | undefined;
  const one = (active: boolean, shown: boolean, probe = false) => (
    <StillHeld active={active}>
      <MessageComposer
        shown={shown}
        session={owner.session}
        scope={scope}
        channelId={destination}
        channelName={destination === "channel" ? "General" : "Random"}
        {...(options.mediaTimeSeconds !== undefined
          ? { mediaTimeSeconds: options.mediaTimeSeconds }
          : {})}
        mediaTargetUrl={options.mediaTargetUrl}
        defaultMention={options.defaultMention}
        requireMention={options.requireMention}
        {...(options.extensions ? { extensions: options.extensions } : {})}
        {...(options.threadRootId
          ? { threadRootId: options.threadRootId }
          : {})}
        sourceRootId={options.sourceRootId}
        {...(options.replyParentId
          ? { replyParentId: options.replyParentId }
          : {})}
        {...(options.onSend ? { onSend: options.onSend } : {})}
      />
      {probe && <InHeldCommit run={onHeld} />}
    </StillHeld>
  );
  const composer = (presented = true, shown = true) => (
    <AgentsContext.Provider value={options.agents}>
      <ConversationPresentation value={presented}>
        {one(held, shown, true)}
        {twin !== undefined && one(twin, shown)}
      </ConversationPresentation>
    </AgentsContext.Provider>
  );
  const view = render(composer(), {
    reactStrictMode: true,
    wrapper: ToastProvider,
  });
  const input = () =>
    within(view.container).getByRole<ComposerInputElement>("textbox");
  const form = () => within(view.container).getByRole("form");
  const send = () =>
    within(view.container).getByRole("button", { name: "Send message" });
  owners.push(owner);
  return {
    ...view,
    owner,
    input,
    fill: (text: string) => fillComposer(input(), text),
    form,
    send,
    scope,
    uploadCalls,
    sign,
    publish,
    otherMembership,
    retargetChannel: (id: string) => {
      destination = id;
      view.rerender(composer());
    },
    present: (presented: boolean, shown = true) =>
      view.rerender(composer(presented, shown)),
    hold: (next: boolean, during?: () => (() => void) | undefined) => {
      held = next;
      onHeld = during;
      view.rerender(composer());
    },
    /** The composer's file queue. */
    files: () =>
      attachmentDraft(
        owner.session,
        `${scope}:draft:${destination}`,
        destination,
      ),
    /** Mounts, holds or (undefined) unmounts the other view's composer. */
    twin: (next: boolean | undefined) => {
      twin = next;
      view.rerender(composer());
    },
  };
}

export const firstMentionTools: readonly Contribution<ComposerTool>[] = [
  {
    id: "fixture",
    key: "test/fixture",
    pluginId: "test",
    revision: "1",
    title: "Fixture tools",
    component: (props: ComposerToolProps) => (
      <button type="button" onClick={() => props.insertMention(first)}>
        First Honey
      </button>
    ),
  },
];
export const firstMentionTool = {
  snapshot: () => firstMentionTools,
  subscribe: () => () => {},
};

/** Runs work in the commit that holds the composer, and its cleanup in the
 * commit that closes it, after the composer's own layout cleanup. */
export function InHeldCommit({
  run,
}: {
  run: (() => (() => void) | undefined) | undefined;
}) {
  const { held } = useReplyHold();
  useLayoutEffect(() => {
    if (held) return run?.();
  }, [held, run]);
  return null;
}

/** Agents of one type whose sessions have `scope`, with one model and no
 * efforts unless `models` are given. */
export const sessionAgents = (
  scope: "thread" | "channel",
  models: readonly {
    id: string;
    label: string;
    efforts: readonly { id: string; label: string }[];
  }[] = [{ id: "fast", label: "Fast", efforts: [] }],
  pubkeys: readonly string[] = [first.pubkey],
  includeSessionControls = true,
) => {
  const snapshot = {
    status: "ready",
    agents: pubkeys.map((pubkey) => ({
      key: pubkey,
      pubkey,
      name: "Honey",
      type: "test/agent",
    })),
  };
  let state: "idle" | "active" | "compacting" | "unavailable" = "idle";
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const serviceListeners = new Set<() => void>();
  const types = [
    {
      key: "test/agent",
      models: () => ({ current: "fast", models }),
      ...(includeSessionControls
        ? {
            sessionControls: {
              scope: () => scope,
              state: () => state,
              run: async () => {},
              subscribe,
            },
          }
        : {}),
    },
  ];
  const session = vi.fn<Agents["session"]>(async () => {});
  return {
    subscribe: (listener: () => void) => {
      serviceListeners.add(listener);
      return () => {
        serviceListeners.delete(listener);
      };
    },
    snapshot: () => snapshot,
    types: () => types,
    find: (pubkey: string) =>
      snapshot.agents.find((agent) => agent.pubkey === pubkey),
    joinable: () => [],
    sessionState: () => state,
    session,
    setSessionState(
      next: typeof state,
      source: "harness" | "agents" = "harness",
    ) {
      state = next;
      for (const listener of source === "agents" ? serviceListeners : listeners)
        listener();
    },
  } as unknown as Agents & {
    session: typeof session;
    setSessionState(next: typeof state, source?: "harness" | "agents"): void;
  };
};

export const editableMessage = (
  overrides: Partial<ChannelMessage> = {},
): ChannelMessage => ({
  id: "c".repeat(64),
  channelId: "channel",
  authorId: first.pubkey,
  createdAt: 10,
  content: "Original message",
  replyCount: 0,
  participants: [],
  mentions: [],
  attachments: [],
  reactions: [],
  ...overrides,
});

export function mountSoloChat(
  members: readonly string[],
  options: { history?: "idle" | "loading" | "ready"; viewer?: string } = {},
) {
  const viewer = options.viewer ?? "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setHistory(options.history ?? "ready");
  h.setLibrary([first, second]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  const list = {
    status: "ready" as const,
    channels: [{ id: "channel", channelType: "solo" as const, members }],
  };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => list },
    } as unknown as RelaySession,
  });
  return { h, viewer };
}
export const pillNamed = (names: string) =>
  screen.getByRole("status", { name: `Sending to ${names}. Change agents` });

export function folderChips() {
  const publishes: ComposerCompletionProps["publish"][] = [];
  function Completion({ publish }: ComposerCompletionProps) {
    useLayoutEffect(() => {
      publishes.push(publish);
    }, [publish]);
    return null;
  }
  const provider: Contribution<ComposerCompletion> = {
    id: "folders",
    key: "buzz.mentions/folders",
    pluginId: "buzz.mentions",
    endKeys: MENTION_END_KEYS,
    style: "mention",
    revision: "bundled",
    title: "Folder",
    match: ({ text, start }) => mentionQuery(text, start),
    component: Completion,
  };
  bundledContribution(provider);
  const providers = [provider];
  const folder = { kind: "folder", id: "/notes", label: "@notes" };
  return {
    folder,
    completions: { snapshot: () => providers, subscribe: () => () => {} },
    type(h: Pick<ReturnType<typeof mount>, "fill" | "input">, text: string) {
      h.fill(text);
      act(() => {
        publishes.at(-1)?.({
          items: [{ id: "notes", label: "notes", edit: { token: folder } }],
        } as unknown as CompletionResult);
      });
      fireEvent.keyDown(h.input(), { key: "Enter" });
    },
  };
}

/** A mention provider the test publishes for, over the real `@` syntax. */
export function mountPendingMention(
  options: Partial<MessageComposerProps> = {},
  agents?: Agents,
) {
  const publishes: ComposerCompletionProps["publish"][] = [];
  function Completion({ publish }: ComposerCompletionProps) {
    useLayoutEffect(() => {
      publishes.push(publish);
    }, [publish]);
    return null;
  }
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
      component: Completion,
    },
  ];
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const h = mount(
    {
      ...options,
      extensions: {
        tools: none,
        inline: none,
        completions: { snapshot: () => completions, subscribe: () => () => {} },
      },
    },
    undefined,
    undefined,
    agents,
  );
  const resolve = vi.fn<CompletionPending["resolve"]>();
  const publish = () => {
    const publish = publishes.at(-1);
    if (!publish) throw new Error("No mention query observed");
    return publish;
  };
  return {
    ...h,
    resolve,
    /** How many `@` queries the provider has been mounted for. */
    queries: () => publishes.length,
    publish,
    /** Type `@name`, publish an undecided result for it, then type `key`.
     * Returns the keydown's default-prevented state inverted: false when held. */
    hold(name: string, outcome: Promise<CompletionResolution>, key = " ") {
      resolve.mockImplementation(() => outcome);
      h.fill(`@${name}`);
      act(() => {
        publish()({ items: [], spacePending: { name, resolve } });
      });
      return fireEvent.keyDown(h.input(), { key });
    },
    chip: (name: string) =>
      within(h.input()).queryByRole("img", {
        name: `Resolving mention ${name}`,
      }),
  };
}
