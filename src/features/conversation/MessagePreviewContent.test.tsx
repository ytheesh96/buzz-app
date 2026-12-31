// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { InboxRowButton } from "../../bundled/inbox/InboxRow";
import type { Contribution } from "../../plugins/contributions";
import type { InboxItem } from "../relay/inbox";
import type { InboxFeedSnapshot } from "../relay/inbox-feed";
import type { RelaySession } from "../relay/session";
import type { MessageRenderer } from "./contracts";
import { MessagePreviewProvider } from "./MessagePreviewContent";

afterEach(cleanup);

const renderer = (id: string, preview: MessageRenderer["preview"]) =>
  ({
    id,
    key: `example/${id}`,
    title: id,
    matches: () => false,
    component: () => null,
    preview,
  }) as unknown as Contribution<MessageRenderer>;

const mic = "b".repeat(64);
const profiles = new Map([[mic, { name: "Mic" }]]);
const channels = { channels: [] };
const session = {
  scope: "https://relay.example.com:viewer",
  profiles: { subscribe: () => () => {}, snapshot: () => profiles },
  channels: { list: () => channels, subscribeList: () => () => {} },
} as unknown as RelaySession;

const item = {
  id: "row",
  channelId: "room",
  authorId: "a".repeat(64),
  createdAt: 1,
  messageId: "message",
  messageIds: [],
  preview: "original text",
  previewMentions: { content: "original text", mentions: [] },
  unreadCount: 0,
  manual: false,
} as unknown as InboxItem;

function showRow(
  renderers: readonly Contribution<MessageRenderer>[],
  shown = item,
) {
  const messages = { snapshot: () => renderers, subscribe: () => () => {} };
  render(
    <MessagePreviewProvider messages={messages}>
      <InboxRowButton
        item={shown}
        identity={{ sender: "Sender", context: "DM", profile: undefined }}
        session={session}
        feed={{ incomplete: [] } as unknown as InboxFeedSnapshot}
        time="now"
      />
    </MessagePreviewProvider>,
  );
}

it("shows a renderer's preview text in an Activity row and follows its changes", () => {
  let name = "Loading";
  let changed = () => {};
  showRow([
    // Registered first, but its key sorts last.
    renderer("z-late", { text: () => "Late" }),
    renderer("broken", {
      text: () => {
        throw new Error("broken");
      },
    }),
    renderer("poll", {
      text: ({ content, scope }) =>
        content === "original text" && scope === session.scope
          ? `**Poll:** ${name}`
          : undefined,
      subscribe: (listener) => {
        // Became ready after the first draw, before anyone was listening.
        name = "Lunch";
        changed = listener;
        return () => {};
      },
    }),
  ]);
  expect(screen.getByText("Poll: Lunch")).toBeInTheDocument();
  name = "Dinner";
  act(() => changed());
  expect(screen.getByText("Poll: Dinner")).toBeInTheDocument();
});

it("doesn't bind the message's mentions in a renderer's text", () => {
  showRow([renderer("poll", { text: () => "@Mic started a poll" })], {
    ...item,
    preview: "@Mic lunch?",
    previewMentions: { content: "@Mic lunch?", mentions: [mic] },
  });
  expect(screen.getByText("@Mic started a poll")).toBeInTheDocument();
});

it("keeps the message's own text when no renderer answers", () => {
  showRow([
    renderer("other", { text: () => undefined }),
    renderer("blank", { text: () => " " }),
  ]);
  expect(screen.getByText("original text")).toBeInTheDocument();
});
