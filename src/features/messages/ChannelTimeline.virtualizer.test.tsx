import { setThreadTitlePresentation } from "./thread-title-preference";
// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, type ComponentProps } from "react";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createRelaySession } from "../relay/session";
import type { LiveCallbacks } from "../relay/live";
import {
  completeHeads,
  flush,
  keypair,
  message,
  roster,
  scriptedTransport,
} from "../relay/testing";
import { ChannelTimeline } from "./ChannelTimeline";
import { selectNewestMessage, selectedMessage } from "./message-selection";

// The real Virtua Virtualizer, driven by a ResizeObserver that reports sizes,
// so a list item can be re-rendered by Virtua alone and by the Timeline.
const rowRenders = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("./MessageRow", async (original) => {
  const actual = await original<typeof import("./MessageRow")>();
  return {
    ...actual,
    MessageRow(props: ComponentProps<typeof actual.MessageRow>) {
      rowRenders.ids.push(props.row.id);
      return <actual.MessageRow {...props} />;
    },
  };
});

type Entry = {
  target: Element;
  contentRect: { width: number; height: number };
};
const observers = new Set<{
  callback: (entries: Entry[]) => void;
  targets: Set<Element>;
  virtua: boolean;
}>();
const viewer = keypair(),
  other = keypair(),
  relay = keypair();
const owners: { dispose(): void }[] = [];

beforeEach(() => {
  rowRenders.ids.length = 0;
  vi.stubGlobal("scrollTo", () => {});
  Element.prototype.scrollTo = () => {};
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.parentElement;
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly watch = {
        callback: undefined as unknown as (entries: Entry[]) => void,
        targets: new Set<Element>(),
        virtua: new Error().stack?.includes("node_modules/virtua") ?? false,
      };
      constructor(callback: (entries: Entry[]) => void) {
        this.watch.callback = callback;
        observers.add(this.watch);
      }
      observe(target: Element) {
        this.watch.targets.add(target);
      }
      unobserve(target: Element) {
        this.watch.targets.delete(target);
      }
      disconnect() {
        observers.delete(this.watch);
      }
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(Element.prototype, "scrollTo");
  observers.clear();
  for (const owner of owners.splice(0)) owner.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** Virtua's own observer: the one that watches list items. */
function resizeVirtualizer(viewport: number, rows = true) {
  act(() => {
    for (const { callback, targets, virtua } of observers) {
      if (!virtua) continue;
      callback(
        [...targets]
          .filter((target) => rows || target.tagName !== "LI")
          .map((target) => ({
            target,
            contentRect: {
              width: 800,
              height: target.tagName === "LI" ? 60 : viewport,
            },
          })),
      );
    }
  });
}

async function mount({
  gutter = false,
  titleLast = false,
  // More titles after the first, each folded behind its gutter mark.
  moreTitles = 0,
  // Messages after the titles, enough to fill the opening size estimate.
  tail = 0,
  // Messages between the first one and the title.
  lead = 0,
  // Someone joins after each title but the last, inside its gutter run.
  joins = false,
  // Titles after the first message with a message after each, so that each
  // title has a gutter mark of its own.
  marks = 0,
  // Each of those titles starts a new day.
  days = false,
  // False leaves the rows unmeasured: Virtua knows only the viewport.
  measure = true,
} = {}) {
  if (gutter) setThreadTitlePresentation("viewer", "c", "gutter");
  let live: LiveCallbacks | undefined;
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession(
    {
      ...wire.transport,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  owner.session.channels.ensure("c");
  let at = 0;
  const many = (length: number, text: string, tags?: string[][]) =>
    Array.from({ length }, (_, i) =>
      message(other, "c", `${text} ${i}`, ++at, tags),
    );
  const first = message(other, "c", "First message", ++at);
  const joined: ReturnType<typeof message>[] = [];
  const join = () => {
    const event = message(other, "c", "Someone joined", ++at);
    joined.push(event);
    return event;
  };
  const before = [
    ...Array.from({ length: marks }, () => {
      if (days) at += 172_800;
      return [
        message(other, "c", "A title alone", ++at, [["thread-title", "1"]]),
        ...(joins ? [join()] : []),
        message(other, "c", "A message between", ++at),
      ];
    }).flat(),
    ...many(lead, "Earlier message"),
  ];
  const coordination = message(other, "c", "Agent coordination", ++at, [
    ["audience", "agents"],
  ]);
  const titleAt = ++at;
  const titles = many(moreTitles, "Another title", [
    ["thread-title", "1"],
  ]).flatMap((event) => (joins ? [event, join()] : [event]));
  const last = message(other, "c", "Last message", ++at);
  const title = message(
    other,
    "c",
    "A title in the gutter",
    titleLast ? ++at : titleAt,
    [["thread-title", "1"]],
  );
  const events = [
    first,
    ...before,
    gutter ? title : coordination,
    ...titles,
    last,
    ...many(tail, "Later message"),
  ];
  live?.receive([roster(relay, "c", [viewer.pubkey], 1), ...events]);
  completeHeads(wire, relay, events);
  await flush();
  const loaded = owner.session.channels.window("c");
  const joinedIds = new Set(joined.map((event) => event.id));
  const rows = {
    ...loaded,
    rows: loaded.rows.map((row) =>
      joinedIds.has(row.id)
        ? {
            ...row,
            membership: {
              type: "member_joined" as const,
              actor: other.pubkey,
              target: row.id,
            },
          }
        : row,
    ),
  };
  const tree = (props: { openThreadRootId?: string } = {}) => (
    <StrictMode>
      <ToastProvider>
        <ChannelTimeline
          channelId="c"
          scope="viewer"
          queries={owner.session}
          window={rows}
          onOpenLink={() => false}
          {...(gutter ? { onOpenThread() {} } : {})}
          {...props}
        />
      </ToastProvider>
    </StrictMode>
  );
  const result = render(tree());
  for (let i = 0; i < 3; i++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    resizeVirtualizer(600, measure);
  }
  const row = (id: string) =>
    document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  return { first, last, title, rows, row, tree, rerender: result.rerender };
}

it("renders the timeline rows through the real Virtualizer", async () => {
  const h = await mount();
  expect(h.row(h.first.id)).not.toBeNull();
  expect(h.row(h.last.id)).not.toBeNull();
});

it("serves current elements when the rows are unchanged but the open thread or an expanded activity changes", async () => {
  const user = userEvent.setup();
  const h = await mount();
  const first = h.row(h.first.id);
  expect(first).not.toBeNull();
  expect(first).not.toHaveAttribute("aria-current");

  h.rerender(h.tree({ openThreadRootId: h.first.id }));
  expect(h.row(h.first.id)).toHaveAttribute("aria-current", "true");
  expect(h.row(h.last.id)).not.toHaveAttribute("aria-current");

  h.rerender(h.tree({ openThreadRootId: h.last.id }));
  expect(h.row(h.first.id)).not.toHaveAttribute("aria-current");
  expect(h.row(h.last.id)).toHaveAttribute("aria-current", "true");

  const disclosure = screen.getByRole("button", {
    name: /^Show activity history: .*Agent coordination$/,
  });
  expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await user.click(disclosure);
  expect(
    screen.getByRole("button", {
      name: /^Collapse activity history: .*Agent coordination$/,
    }),
  ).toHaveAttribute("aria-expanded", "true");
});

it("keeps the rendered list items when only the Virtualizer re-renders", async () => {
  const h = await mount();
  rowRenders.ids.length = 0;
  resizeVirtualizer(601);
  resizeVirtualizer(602);
  expect(rowRenders.ids).toEqual([]);

  h.rerender(h.tree({ openThreadRootId: h.first.id }));
  expect(rowRenders.ids.length).toBeGreaterThan(0);
});

it("measures a gutter disclosure and keeps its title controls current through a virtualizer resize", async () => {
  const user = userEvent.setup();
  const h = await mount({ gutter: true });
  const mark = screen.getByRole("button", {
    name: /thread: A title in the gutter/,
  });
  expect(h.row(h.title.id)).toBeNull();
  await user.click(mark);
  expect(h.row(h.title.id)).not.toBeNull();
  const tray = screen.getByRole("region", { name: "1 update" });
  resizeVirtualizer(602);
  expect(
    within(tray).getByRole("button", {
      name: /^Thread by .*: A title in the gutter/,
    }),
  ).toBeVisible();
  await user.click(mark);
  expect(h.row(h.title.id)).toBeNull();
});

it("selects the newest visible message while gutter titles are collapsed and includes open tray rows", async () => {
  const user = userEvent.setup();
  const h = await mount({ gutter: true, titleLast: true });
  const history = screen.getByRole("region", {
    name: "Channel message history",
  });
  expect(selectNewestMessage(history)).toBe(true);
  expect(selectedMessage()?.row.id).toBe(h.last.id);
  const mark = screen.getByRole("button", {
    name: /thread: A title in the gutter/,
  });
  await user.click(mark);
  expect(selectNewestMessage(history)).toBe(true);
  expect(selectedMessage()?.row.id).toBe(h.title.id);
  await user.click(mark);
  expect(selectNewestMessage(history)).toBe(true);
  expect(selectedMessage()?.row.id).toBe(h.last.id);
});

it("shows the messages around a run of folded titles together before any row is measured", async () => {
  const h = await mount({
    gutter: true,
    moreTitles: 100,
    tail: 12,
    measure: false,
  });
  expect(h.row(h.first.id)).not.toBeNull();
  expect(h.row(h.last.id)).not.toBeNull();
});

it("shows the messages before a gutter run that people joined in before any row is measured", async () => {
  const h = await mount({
    gutter: true,
    lead: 10,
    moreTitles: 10,
    joins: true,
    measure: false,
  });
  expect(h.row(h.first.id)).not.toBeNull();
  expect(h.row(h.last.id)).not.toBeNull();
});

it("shows the messages between gutter marks together before any row is measured", async () => {
  const h = await mount({ gutter: true, marks: 10, measure: false });
  expect(h.row(h.first.id)).not.toBeNull();
  // A closed mark's own row has no height: giving each one room would push
  // the last message out, and take that room back once the marks measure.
  expect(h.row(h.last.id)).not.toBeNull();
});

it("leaves room for the day line above a gutter mark before any row is measured", async () => {
  const h = await mount({
    gutter: true,
    marks: 10,
    days: true,
    measure: false,
  });
  expect(h.row(h.first.id)).not.toBeNull();
  // Each mark's row also shows its day: given no height, the whole channel
  // would mount.
  expect(h.row(h.last.id)).toBeNull();
});

it("leaves room for the people who joined at a gutter mark before any row is measured", async () => {
  const h = await mount({
    gutter: true,
    marks: 10,
    joins: true,
    measure: false,
  });
  expect(h.row(h.first.id)).not.toBeNull();
  expect(h.row(h.last.id)).toBeNull();
});
