// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ContributionReader,
  TimelineItem,
  TimelineItemSource,
} from "../conversation/contracts";
import type { Contribution } from "../../plugins/contributions";
import type { RelaySession } from "../relay/session";
import type { ChannelMessage } from "../relay/contracts";
import {
  placeTimelineItems,
  TimelineItems,
  TimelineNotice,
  useTimelineItems,
  type TimelineEntry,
} from "./TimelineItems";

afterEach(cleanup);

const row = (id: string, createdAt: number): ChannelMessage => ({
  id,
  channelId: "chat",
  authorId: "a".repeat(64),
  content: id,
  createdAt,
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
});

function source(
  over: Partial<Contribution<TimelineItemSource>> = {},
): Contribution<TimelineItemSource> {
  return {
    id: "lines",
    title: "Lines",
    items: () => [],
    subscribe: () => () => {},
    component: ({ item }) => <p>{item.id}</p>,
    key: "plugin/lines",
    pluginId: "plugin",
    revision: "1",
    ...over,
  };
}
const entry = (item: TimelineItem, src = source()): TimelineEntry => ({
  source: src,
  item,
});
const ids = (list: readonly TimelineEntry[] | undefined) =>
  (list ?? []).map((e) => e.item.id);

it("places items after their message, else by time, and holds items outside the loaded history", () => {
  const rows = [
    row("m1", 100),
    { ...row("joins", 200), membershipRows: [row("j1", 200), row("j2", 201)] },
    row("m3", 300),
  ];
  const head = { complete: true, atHead: true };
  const placed = placeTimelineItems(
    rows,
    [
      entry({ id: "anchored", at: 250_000, after: "m1" }),
      entry({ id: "in-group", at: 0, after: "j2" }),
      entry({ id: "later", at: 299_999 }),
      entry({ id: "earlier", at: 150_000 }),
      entry({ id: "end", at: 900_000 }),
      entry({ id: "unloaded-anchor", at: 100_500, after: "gone" }),
      entry({ id: "first", at: 5_000 }),
    ],
    head,
  );
  expect(ids(placed.after.get("m1"))).toEqual([
    "unloaded-anchor",
    "earlier",
    "anchored",
  ]);
  expect(ids(placed.after.get("joins"))).toEqual(["in-group", "later"]);
  expect(ids(placed.after.get("m3"))).toEqual(["end"]);
  expect(ids(placed.before)).toEqual(["first"]);

  // Older or newer history still to load: those items wait for it.
  const partial = placeTimelineItems(
    rows,
    [entry({ id: "first", at: 5_000 }), entry({ id: "end", at: 900_000 })],
    { complete: false, atHead: false },
  );
  expect(partial.before).toEqual([]);
  expect(partial.after.size).toBe(0);
});

const session = {
  profiles: { snapshot: () => new Map(), subscribe: () => () => {} },
  media: () => undefined,
} as unknown as RelaySession;

function reader(
  list: readonly Contribution<TimelineItemSource>[],
): ContributionReader<TimelineItemSource> {
  return { snapshot: () => list, subscribe: () => () => {} };
}

function Timeline({
  items,
  open,
}: {
  items: ContributionReader<TimelineItemSource>;
  open(target: string): boolean;
}) {
  const entries = useTimelineItems(items, session, "chat");
  const placed = placeTimelineItems([row("m1", 1)], entries, {
    complete: true,
    atHead: true,
  });
  return (
    <TimelineItems
      entries={placed.after.get("m1")}
      host={{
        session,
        channelId: "chat",
        reader: items,
        canOpen: () => true,
        open,
      }}
    />
  );
}

it("shows a source's items for the conversation, follows its updates, and opens targets through the host", () => {
  let items: readonly TimelineItem[] = [{ id: "start", at: 2_000 }];
  const listeners = new Set<() => void>();
  const scopes: string[] = [];
  const src = source({
    items: (scope) => {
      scopes.push(scope.channelId);
      return items;
    },
    subscribe: (_scope, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    component: ({ item, session: s, open }) => (
      <TimelineNotice
        session={s}
        avatars={[{ pubkey: "b".repeat(64), name: "Giraffe", agent: true }]}
        parts={[
          {
            text: "Po",
            onClick: () => open(`worker:${item.id}`),
            label: "Open Po's chat",
          },
          " ",
          item.id === "end" ? { text: "failed", tone: "danger" } : "started",
        ]}
      />
    ),
  });
  const open = vi.fn(() => true);
  const view = render(<Timeline items={reader([src])} open={open} />);
  expect(screen.getByText("started")).toBeInTheDocument();
  expect(scopes.every((id) => id === "chat")).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Open Po's chat" }));
  expect(open).toHaveBeenCalledWith("worker:start");

  items = [...items, { id: "end", at: 3_000 }];
  act(() => {
    for (const listener of listeners) listener();
  });
  expect(screen.getByText("failed")).toBeInTheDocument();
  expect(
    screen.getAllByRole("button", { name: "Open Po's chat" }),
  ).toHaveLength(2);

  view.unmount();
  expect(listeners.size).toBe(0);
});

it("a throwing source draws nothing and leaves the others", () => {
  const broken = source({
    key: "broken/lines",
    items: () => {
      throw new Error("boom");
    },
  });
  const ok = source({ items: () => [{ id: "fine", at: 2_000 }] });
  render(<Timeline items={reader([broken, ok])} open={() => true} />);
  expect(screen.getByText("fine")).toBeInTheDocument();
});

it("keeps a line with a truncating part on one line: only that part shortens, with its full text on hover", () => {
  const label = "“Connectors UI redesign, per-agent MCP servers”";
  const { container } = render(
    <TimelineNotice
      session={session}
      avatars={[
        { pubkey: "b".repeat(64), name: "Giraffe", agent: true },
        { pubkey: "c".repeat(64), name: "Po", agent: true },
      ]}
      parts={[
        { text: "Po", onClick: () => {}, label: "Open Po's chat" },
        " was cancelled on ",
        {
          text: label,
          onClick: () => {},
          label: "Open Po's chat",
          truncate: true,
        },
        " · 2m 52s",
      ]}
    />,
  );
  const notice = container.querySelector("[data-timeline-notice]");
  expect(notice).toHaveAttribute("data-one-line");
  expect(
    notice?.querySelectorAll(
      "[data-timeline-notice] > span > [data-avatar-shape]",
    ),
  ).toHaveLength(2);
  const shortened = notice?.querySelectorAll(
    "p > [title]",
  ) as NodeListOf<HTMLElement>;
  expect([...shortened].map((el) => el.textContent)).toEqual([label]);
  expect(shortened[0]).toHaveAttribute("title", label);
  // Plain words are their own spans, so their spaces survive the one-line layout.
  expect(notice?.querySelector("p")?.children).toHaveLength(4);
  expect(notice?.querySelector("p")).toHaveTextContent(
    `Po was cancelled on ${label} · 2m 52s`,
  );

  // Without a truncating part, the line wraps as membership lines do.
  cleanup();
  const plain = render(
    <TimelineNotice session={session} parts={["Po ", "joined"]} />,
  );
  expect(
    plain.container.querySelector("[data-timeline-notice]"),
  ).not.toHaveAttribute("data-one-line");
});

it("makes an avatar with onClick a button that runs it; others stay decorative", () => {
  const openWorker = vi.fn();
  const { container } = render(
    <TimelineNotice
      session={session}
      avatars={[
        { pubkey: "b".repeat(64), name: "Giraffe", agent: true },
        {
          pubkey: "c".repeat(64),
          name: "Po",
          agent: true,
          onClick: openWorker,
          label: "View Po profile",
        },
      ]}
      parts={[{ text: "Po", onClick: openWorker, label: "View Po profile" }]}
    />,
  );
  const avatarButton = container.querySelector(
    "[data-timeline-notice] > span > button[data-avatar-shape]",
  ) as HTMLButtonElement;
  expect(avatarButton).toHaveAttribute("aria-label", "View Po profile");
  expect(avatarButton).toHaveAttribute("tabindex", "-1");
  fireEvent.click(avatarButton);
  expect(openWorker).toHaveBeenCalledTimes(1);
  expect(
    container.querySelectorAll(
      "[data-timeline-notice] > span > span[aria-hidden=true]",
    ),
  ).toHaveLength(1);
});
