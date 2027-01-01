// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, StrictMode, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginRuntime } from "../../plugins/runtime";
import { AgentsContext } from "../agents/react";
import type { Agents } from "../agents/service";
import {
  agent,
  human,
  other,
  root,
  secondRoot,
  fixture,
  entry,
  telemetry,
  telemetryTurn,
} from "../messages/typing-indicator-testing";
import { setDetailsDisplayPreference } from "../messages/details-preference";
import { ConversationService } from "./service";
import type { RelaySession } from "../relay/session";
import type { ChannelMessage } from "../relay/contracts";

import { stubAvatarBrowserApis } from "../agents/avatar-testing";

stubAvatarBrowserApis();

const dispose: (() => Promise<unknown>)[] = [];
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = () => {};
});

afterEach(async () => {
  cleanup();
  for (const release of dispose.splice(0)) await release();
  if (originalScrollIntoView)
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

it("renders controlled native reply grouping through a retained reader's UI", async () => {
  const host = new Context();
  const runtime = new PluginRuntime(host, async () => ({ apply() {} }));
  const conversation = new ConversationService(host);
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });

  function RetainedReader({ replies }: { replies: readonly string[] }) {
    const [open, setOpen] = useState(false);
    const h = createElement;

    return h(
      "section",
      { "aria-label": "Retained messages" },
      h(conversation.ui.ReplyBranch, {
        message: h("div", { "data-message-id": "root" }, "Root message"),
        layout: "thread",
        summary: h(conversation.ui.ReplySummary, {
          count: replies.length,
          participants: [],
          resolveName: (_id, fallback) => fallback,
          media: () => undefined,
        }),
        label: replies.length
          ? `View ${replies.length} ${replies.length === 1 ? "reply" : "replies"}`
          : "View thread",
        collapseLabel: "Collapse replies",
        hasReplies: replies.length > 0,
        open,
        depth: 0,
        onExpand: () => setOpen(true),
        onCollapse: () => setOpen(false),
        children: replies.map((id) =>
          h("div", { key: id, "data-message-id": id }, id),
        ),
      }),
    );
  }

  const user = userEvent.setup();
  const reader = (replies: readonly string[]) =>
    createElement(StrictMode, null, createElement(RetainedReader, { replies }));
  const view = render(reader([]));

  view.rerender(reader(["reply-one"]));
  const summary = screen.getByRole("button", { name: "View 1 reply" });
  expect(screen.getByText("1 reply")).toBeInTheDocument();

  await user.click(summary);
  expect(await screen.findByText("reply-one")).toHaveFocus();

  const collapse = screen.getByRole("button", { name: "Collapse replies" });
  await user.click(collapse);
  const collapsedSummary = screen.getByRole("button", {
    name: "View 1 reply",
  });
  await waitFor(() => expect(collapsedSummary).toHaveFocus());

  await user.click(collapsedSummary);
  expect(await screen.findByText("reply-one")).toHaveFocus();
  const collapseAgain = screen.getByRole("button", {
    name: "Collapse replies",
  });
  collapseAgain.focus();
  view.rerender(reader([]));

  await waitFor(() => expect(screen.getByText("Root message")).toHaveFocus());
  expect(
    screen.queryByRole("button", { name: /View .* replies?/ }),
  ).not.toBeInTheDocument();
});

it("gives plugins the host image viewer for an image outside any message", async () => {
  const host = new Context();
  const relayed = "https://relay.fixture.test/media/abc.png";
  // A session without transport reads no media, as before connecting.
  let media = (_url: string): string | undefined => undefined;
  const snapshot = {
    origin: "https://relay.fixture.test",
    session: { media: (url: string) => media(url) },
  };
  host.provide("relay", {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as never);
  const runtime = new PluginRuntime(host, async () => ({ apply() {} }));
  const conversation = new ConversationService(host);
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });

  function Picture({ src }: { src: string }) {
    const [open, setOpen] = useState(true);
    return open
      ? createElement(conversation.ui.ImageViewer, {
          src,
          name: "Screenshot",
          onClose: () => setOpen(false),
        })
      : null;
  }

  // Third-party images load directly, whatever the session can read.
  const external = render(
    createElement(Picture, { src: "https://fixture.test/screenshot.png" }),
  );
  expect(
    screen.getByRole("dialog", { name: "Image viewer" }),
  ).toHaveTextContent("Screenshot");
  expect(screen.getByRole("img")).toHaveAttribute(
    "src",
    "https://fixture.test/screenshot.png",
  );
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  external.unmount();

  // Relay media gets the session's signed read, as message media does.
  media = (url) => `/api/relay/media?url=${encodeURIComponent(url)}`;
  render(createElement(Picture, { src: relayed }));
  expect(screen.getByRole("img")).toHaveAttribute(
    "src",
    `/api/relay/media?url=${encodeURIComponent(relayed)}`,
  );
});

const message = (id: string, content: string): ChannelMessage => ({
  id,
  channelId: "general",
  authorId: "author",
  createdAt: 1,
  content,
  mentions: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
  participants: [],
});

it("draws a message body with plugin renderers and no row chrome", async () => {
  const host = new Context();
  const plugin = {
    manifest: { id: "test.cards", name: "Cards", apiVersion: 1 as const },
    enabled: true,
    source: "external" as const,
    revision: "one",
    previous: null,
    reloadable: true,
    error: null,
  };
  const runtime = new PluginRuntime(host, async () => ({
    apply(ctx: Context) {
      ctx.conversation.registerLink({
        id: "docs",
        title: "Docs",
        matches: (url) => url === "https://example.org/docs",
        component: () => <button type="button">Plugin docs</button>,
      });
      ctx.conversation.registerCodeBlock({
        id: "diagram",
        title: "Diagram",
        matches: (language) => language === "diagram",
        component: () => <button type="button">Plugin diagram</button>,
      });
      ctx.conversation.registerInline({
        id: "tada",
        title: "Tada",
        matches: ({ text }) => {
          const start = text.indexOf("tada");
          return start < 0 ? [] : [{ start, end: start + 4 }];
        },
        component: () => createElement("span", null, "🎉"),
      });
      ctx.conversation.registerMessage({
        id: "card",
        title: "Card",
        matches: (message) => message.content.startsWith("card:"),
        component: ({ message }) =>
          createElement("output", null, `Card ${message.content.slice(5)}`),
      });
      ctx.conversation.registerMessage({
        id: "broken",
        title: "Broken",
        matches: (message) => message.content.startsWith("broken:"),
        component: () => {
          throw new Error("broken card");
        },
      });
    },
  }));
  const conversation = new ConversationService(host);
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });
  runtime.reconcile([plugin]);
  await waitFor(() => expect(conversation.messages.snapshot()).toHaveLength(2));

  const opened: string[] = [];
  const body = (content: string) =>
    createElement(conversation.ui.MessageBody, {
      row: message(content, content),
      media: () => undefined,
      onOpenLink: (url) => {
        opened.push(url);
        return true;
      },
      lines: 2,
    });

  const user = userEvent.setup();
  const text = render(
    body(
      "tada **notes** at https://example.com/notes\n\n```sh\npnpm test\n```",
    ),
  );
  expect(screen.getByText("🎉")).toBeInTheDocument();
  expect(screen.getByText("notes").tagName).toBe("STRONG");
  expect(screen.getByText("pnpm test").closest("pre")).not.toBeNull();
  expect(screen.queryByRole("group", { name: "Message actions" })).toBeNull();
  await user.click(screen.getByRole("link", { name: /example\.com\/notes/ }));
  expect(opened).toEqual(["https://example.com/notes"]);
  text.unmount();

  // A plugin card replaces the Markdown, and a failing one falls back to it.
  render(body("card:launch"));
  expect(screen.getByText("Card launch")).toBeInTheDocument();
  render(body("broken:launch"));
  expect(await screen.findByText("broken:launch")).toBeInTheDocument();
  cleanup();

  const { MessageBubble, MessageBody } = conversation.ui;
  expect(MessageBody.supportsPreview).toBe(true);
  if (!MessageBubble) throw new Error("Missing preview surface");
  const media = vi.fn(() => "https://example.org/image.png");
  const view = render(
    <MessageBubble own>
      <MessageBody
        preview
        row={message(
          "preview",
          [
            "card: **tada** [docs](https://example.org/docs)",
            "||secret [hidden](https://example.org/secret)||",
            "![image](https://example.org/image.png)",
            "```diagram\na -> b\n```",
          ].join("\n\n"),
        )}
        media={media}
        onOpenLink={() => true}
      />
    </MessageBubble>,
  );
  expect(screen.getByText("tada").tagName).toBe("STRONG");
  expect(screen.getByText("a -> b").closest("pre")).not.toBeNull();
  expect(screen.getByRole("link")).toHaveAccessibleName("docs");
  expect(view.container).not.toHaveTextContent(/secret|hidden|🎉/);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(media).not.toHaveBeenCalled();
});

function previewService() {
  const host = new Context();
  const open = vi.fn();
  host.provide("navigation", { open } as never);
  const runtime = new PluginRuntime(host, async () => ({ apply() {} }));
  const { MessageBody } = new ConversationService(host).ui;
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });
  const preview = (row: ChannelMessage, collapsible?: true) => (
    <MessageBody
      preview
      collapsible={collapsible}
      row={row}
      media={() => undefined}
      onOpenLink={() => false}
    />
  );
  return { MessageBody, open, preview };
}

it("shows only the brief and keeps a forwarded copy separate from the author's note", () => {
  const { preview } = previewService();
  const row = message("one", "Notice\n\n⏱ 1:23 — **Brief**\n\nPrivate details");
  const view = render(
    preview({
      ...row,
      audience: "details",
      relayedFrom: { agent: "agent", verified: true, notice: "Notice" },
    }),
  );
  expect(view.container).toHaveTextContent(/^Brief$/);
  const details = (content: string) =>
    preview({ ...message("summary", content), audience: "details" });
  view.rerender(
    details("[1]: https://example.org\n\nSummary\n\nPrivate details"),
  );
  expect(view.container).toHaveTextContent(/^Summary$/);
  for (const payload of [
    "[\n\n1, 2]",
    "[1,\n\n",
    "[1]: https://example.org\n\n[\n\n1, 2]",
  ]) {
    view.rerender(details(payload));
    expect(view.container).toHaveTextContent(/\S/);
    expect(view.container).not.toHaveTextContent("[");
  }
  view.rerender(
    preview({
      ...row,
      forward: {
        note: "Read [docs][ref]",
        snapshot: {
          ...message("copy", "Original copy\n\n[ref]: https://example.org"),
          authorName: "Morgan",
        },
      },
    }),
  );
  expect(screen.getByText("Original copy")).toBeVisible();
  expect(screen.getByText("Read [docs][ref]")).toBeVisible();
  expect(screen.queryByRole("link")).toBeNull();
  for (const sensitive of [
    { ...message("diff", "private patch"), diff: { truncated: false } },
    {
      ...message("raw", '{"text":"private payload"}'),
      agentEnvelope: true as const,
    },
    message("data", '[0.5, {"private":true}]'),
    { ...message("ordinary", "private notes"), audience: "agents" as const },
  ]) {
    view.rerender(preview(sensitive));
    expect(view.container).toHaveTextContent(/\S/);
    expect(view.container).not.toHaveTextContent(/private/i);
  }
});

it("expands the complete safe preview and keeps it open only for the same message", async () => {
  const { MessageBody, preview } = previewService();
  expect(MessageBody.supportsCollapsiblePreview).toBe(true);
  const user = userEvent.setup();
  const row = message(
    "report",
    [
      "Start [reference][ref] " +
        "word ".repeat(810) +
        "||" +
        "secret ".repeat(360) +
        "||",
      "- first item\n- last item",
      "```sh\nfinish\n```",
      "[ref]: https://example.org/report",
    ].join("\n\n"),
  );
  const view = render(preview(row));
  expect(view.container).not.toHaveTextContent("Start");
  // jsdom has no layout. The body only overflows when folded.
  const observers = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private resize: () => void) {}
      observe() {
        observers.add(this.resize);
      }
      disconnect() {
        observers.delete(this.resize);
      }
    },
  );
  const height = vi
    .spyOn(HTMLElement.prototype, "scrollHeight", "get")
    .mockReturnValue(500);
  const visible = vi
    .spyOn(HTMLElement.prototype, "clientHeight", "get")
    .mockReturnValue(100);
  try {
    view.rerender(preview(row, true));
    expect(screen.getByRole("link", { name: "reference" })).toHaveAttribute(
      "href",
      "https://example.org/report",
    );
    const toggle = screen.getByRole("button", { name: "Show more" });
    await user.click(toggle);
    view.rerender(preview({ ...row }, true));
    expect(toggle).toHaveAccessibleName("Show less");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(view.container).not.toHaveTextContent("secret");
    expect(screen.getByText("last item").closest("li")).not.toBeNull();
    expect(screen.getByText("finish").closest("pre")).not.toBeNull();
    visible.mockReturnValue(500);
    act(() => {
      for (const resize of observers) resize();
    });
    visible.mockReturnValue(100);
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Show more" })).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    view.rerender(preview({ ...row, id: "another" }, true));
    expect(screen.getByRole("button")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    // In a wider pane, even the folded message fits.
    await user.click(screen.getByRole("button"));
    visible.mockReturnValue(500);
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("button")).toBeNull();
  } finally {
    vi.unstubAllGlobals();
    visible.mockRestore();
    height.mockRestore();
  }
});

it.each(["everyone", "details"] as const)(
  "keeps a visible link steady on pointer press and expands on keyboard focus (%s)",
  async (audience) => {
    const { MessageBody } = previewService();
    const user = userEvent.setup();
    const onOpenLink = vi.fn(() => true);
    // jsdom has no layout. Supply overflow so the ordinary preview folds.
    const height = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockReturnValue(500);
    try {
      render(
        <MessageBody
          preview
          collapsible
          row={{
            ...message("report", "[Read](https://example.org/report)\n\nMore"),
            ...(audience === "details" && { audience }),
          }}
          media={() => undefined}
          onOpenLink={onOpenLink}
        />,
      );
      const toggle = screen.getByRole("button");
      const link = screen.getByRole("link");
      await user.pointer({ target: link, keys: "[MouseLeft>]" });
      expect(link).toHaveFocus();
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      await user.pointer("[/MouseLeft]");
      expect(onOpenLink).toHaveBeenCalledWith("https://example.org/report");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      await user.tab();
      expect(toggle).toHaveFocus();
      await user.tab({ shift: true });
      expect(link).toHaveFocus();
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    } finally {
      height.mockRestore();
    }
  },
);

it("keeps details folded until the reader uses the toggle or focuses a clipped link", async () => {
  setDetailsDisplayPreference("open");
  const { preview } = previewService();
  const user = userEvent.setup();
  const row = {
    ...message(
      "report",
      "Summary\n\n[Report][ref] ||secret||\n\n[ref]: https://example.org/report",
    ),
    audience: "details" as const,
  };
  const view = render(preview(row, true));
  const toggle = screen.getByRole("button", { name: "Show more" });
  const body = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  );
  expect(body).toHaveTextContent("Summary");
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  const clicked = vi.fn();
  view.container.addEventListener("click", clicked);
  await user.click(screen.getByText("Summary"));
  expect(clicked).toHaveBeenCalledOnce();
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  await user.click(toggle);
  expect(toggle).toHaveAccessibleName("Show less");
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const link = screen.getByRole("link", { name: "Report" });
  expect(body).toContainElement(link);
  expect(link).toHaveAttribute("href", "https://example.org/report");
  expect(body).not.toHaveTextContent("secret");
  await user.keyboard("{Enter}");
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  await user.keyboard(" ");
  view.rerender(preview({ ...row }, true));
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  view.rerender(preview({ ...row, id: "another" }, true));
  expect(screen.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  await user.tab();
  expect(screen.getByRole("link")).toHaveFocus();
  expect(screen.getByRole("button")).toHaveAttribute("aria-expanded", "true");
});

it("offers expansion for a single details paragraph only when it overflows", async () => {
  const { preview } = previewService();
  const row = {
    ...message("short", "Just a brief."),
    audience: "details" as const,
  };
  const view = render(preview(row, true));
  expect(screen.getByText("Just a brief.")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
  // jsdom doesn't wrap text. Simulate a paragraph that wraps past the brief.
  const height = vi
    .spyOn(HTMLElement.prototype, "scrollHeight", "get")
    .mockReturnValue(500);
  try {
    view.rerender(
      preview(
        { ...row, id: "long", content: `${"word ".repeat(900)}end` },
        true,
      ),
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getByRole("button")).toHaveAttribute("aria-expanded", "true");
    expect(view.container).toHaveTextContent("end");
  } finally {
    height.mockRestore();
  }
});

it("includes a forwarded copy in expandable details only", async () => {
  const { preview } = previewService();
  const row = {
    ...message("forward", "Forwarded"),
    audience: "details" as const,
    forward: {
      note: "Read this",
      snapshot: {
        ...message("copy", "Original **copy** ||secret||"),
        authorName: "Morgan",
      },
    },
  };
  const view = render(preview(row));
  expect(view.container).toHaveTextContent(/^Read this$/);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(preview(row, true));
  const toggle = screen.getByRole("button", { name: "Show more" });
  await userEvent.setup().click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("copy").closest("blockquote")).not.toBeNull();
  expect(view.container).not.toHaveTextContent("secret");
});

it("checks the complete note and copy before showing a long preview", () => {
  const { preview } = previewService();
  const forward = (content: string) => ({
    ...message("forward", "Forwarded"),
    forward: {
      note: "Read this",
      snapshot: { ...message("copy", content), authorName: "Morgan" },
    },
  });
  const view = render(
    preview(forward(`${"copied ".repeat(700)}||private|| **end**`), true),
  );
  expect(screen.getByText("end").closest("blockquote")).not.toBeNull();
  expect(view.container).not.toHaveTextContent("private");
  const payload = `[${" ".repeat(5000)}0.5, {"private":true}]`;
  for (const row of [
    message("array", payload),
    forward(payload),
    message("object", `<!--${"x".repeat(5000)}-->{"private":true}`),
    { ...message("details", payload), audience: "details" as const },
    { ...forward(payload), audience: "details" as const },
    {
      ...message("hidden", "private ".repeat(700)),
      audience: "agents" as const,
    },
  ]) {
    view.rerender(preview(row, true));
    expect(view.container).not.toHaveTextContent("private");
    expect(screen.queryByRole("button")).toBeNull();
  }
  const brief = "Summary\n\n";
  const details = (length: number) => ({
    ...message("limit", brief + "a".repeat(length - brief.length)),
    audience: "details" as const,
  });
  view.rerender(preview(details(4096)));
  expect(view.container).toHaveTextContent(/^Summary$/);
  view.rerender(preview(details(4097)));
  expect(view.container).not.toHaveTextContent("Summary");
  const copy = `${"a".repeat(32_768 - "Read this".length - 2)}🌱`;
  view.rerender(preview({ ...forward(copy), audience: "details" }, true));
  expect(view.container).toHaveTextContent(copy);
  view.rerender(preview({ ...forward(`${copy}x`), audience: "details" }, true));
  expect(view.container).toHaveTextContent(/too long/i);
  expect(view.container).not.toHaveTextContent("Read this");
});

it("uses a neutral preview for costly Markdown in a message, details or forwarded copy", () => {
  const { preview } = previewService();
  // Repeated GFM autolink candidates can take seconds to parse.
  const long = message("long", `x ${"www.a_".repeat(2_666)}`);
  for (const row of [
    long,
    {
      ...message("inline", `Brief\n\n${"*a_ ".repeat(1500)}`),
      audience: "details" as const,
    },
    {
      ...long,
      audience: "details" as const,
      content: `Brief\n\n${long.content}`,
    },
    {
      ...message("forward", "Forwarded"),
      audience: "details" as const,
      forward: {
        note: "Read this",
        snapshot: { ...long, authorName: "Morgan" },
      },
    },
  ]) {
    const { container } = render(preview(row));
    expect(container).toHaveTextContent(/\S/);
    expect(container).not.toHaveTextContent(/www\.a|Brief|Read this/);
    expect(render(preview(row, true)).container).toHaveTextContent(
      /too complex/i,
    );
  }
});

it("shares the autolink budget across the note and copy, including after removing images", () => {
  const { preview } = previewService();
  const link = (length: number) => "https://example.org/".padEnd(length, "a");
  const forward = (note: string, content: string) => ({
    ...message("forward", "Forwarded"),
    forward: {
      note,
      snapshot: { ...message("copy", content), authorName: "Morgan" },
    },
  });
  // Each side fits separately. Removing the image makes one long word.
  const joined = `${link(2200)}![ ](x)${"b".repeat(2200)}`;
  for (const row of [
    message("links", `${link(4000)} ${link(4000)}`),
    forward(link(3000), link(3000)),
    forward(joined, "Copy"),
    forward("Note", joined),
  ]) {
    expect(render(preview(row, true)).container).toHaveTextContent(
      /too complex/i,
    );
  }
  const safe = render(preview(forward(link(2200), link(2200)), true));
  expect(safe.getAllByRole("link")).toHaveLength(2);
});

it("opens only locally readable preview links through the caller or session navigation", async () => {
  const { MessageBody, open } = previewService();
  const viewer = "a".repeat(64);
  const list = {
    status: "ready",
    channels: [{ id: "general", name: "general", members: [viewer] }],
  };
  let revoked = false;
  const refer = vi.fn();
  const assistant = "b".repeat(64);
  const picture = "https://example.org/assistant.png";
  const media = vi.fn((url: string) =>
    url === picture ? "/small-avatar.png" : undefined,
  );
  const session = {
    viewer,
    media: () => undefined,
    scope: `https://example.org:${viewer}`,
    channels: {
      list: () => list,
      subscribeList: () => () => {},
      describe: (id: string) => ({
        state: id === "general" ? "found" : "withheld",
      }),
      revoked: () => revoked,
      refer,
    },
  } as unknown as RelaySession;
  const user = userEvent.setup();
  const onOpenLink = vi.fn((url: string) => url.endsWith("/docs"));
  const view = render(
    <MessageBody
      preview
      session={session}
      participantProfiles={
        new Map([
          [
            viewer,
            {
              name: "Morgan",
              picture:
                "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
            },
          ],
          [assistant, { name: "Sky", isAgent: true as const, picture }],
        ])
      }
      scope={`https://other.example.org:${viewer}`}
      row={{
        ...message(
          "link",
          [
            "Please see [](https://example.org/public) before Friday.",
            "[1](buzz://channel/general)",
            "@Morgan and @Sky in #general",
            "[web](https://example.org/docs)",
            "[private](https://example.org/open/channel/private)",
            "[unknown](buzz://unknown)",
            "[malformed](https://example.org/open/channel/)",
            "[unsafe](javascript:alert)",
          ].join(" "),
        ),
        // Folding a linked thumbnail leaves its link label empty.
        attachmentSeams: ["Please see [".length],
        attachments: [{ url: "https://example.org/i.png", kind: "image" }],
        mentions: [viewer, assistant],
      }}
      media={media}
      onOpenLink={onOpenLink}
      canOpenLink={() => false}
    />,
  );
  const channel = screen.getByRole("link", { name: "1" });
  const web = screen.getByRole("link", { name: "web" });
  expect(view.container).toHaveTextContent("Please see before Friday.");
  expect(screen.getByRole("link", { name: "#general" })).toHaveAttribute(
    "href",
    "buzz://channel/general",
  );
  expect(view.container).toHaveTextContent("Morgan");
  const avatars = view.container.querySelectorAll("img");
  expect(avatars).toHaveLength(2);
  expect(avatars[0]?.getAttribute("src")).toMatch(/^data:image\/gif/);
  expect(avatars[1]).toHaveAttribute("src", "/small-avatar.png");
  expect(media).toHaveBeenCalledWith(picture, "small");
  expect(media.mock.calls.every(([url]) => url === picture)).toBe(true);
  expect(screen.queryByRole("button")).toBeNull();
  await user.hover(channel);
  await user.tab();
  expect(channel).toHaveFocus();
  expect(screen.getAllByRole("link")).toHaveLength(3);
  expect(refer).not.toHaveBeenCalled();
  expect(onOpenLink).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      channelId: "general",
      scope: { communityOrigin: "https://example.org", viewer },
    }),
  );
  expect(fireEvent.click(web)).toBe(false);
  expect(onOpenLink).toHaveBeenLastCalledWith("https://example.org/docs");
  expect(fireEvent.click(web, { ctrlKey: true })).toBe(true);
  revoked = true;
  expect(fireEvent.click(channel)).toBe(false);
  expect(open).toHaveBeenCalledTimes(1);
  expect(onOpenLink).toHaveBeenCalledTimes(2);
});

function pluginVideo(scope: string) {
  const ctx = new Context();
  const runtime = new PluginRuntime(ctx, async () => ({ apply() {} }));
  new ConversationService(ctx);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  dispose.push(async () => {
    play.mockRestore();
    await runtime.dispose();
    await ctx.fiber.dispose();
  });

  const row = {
    id: "clip",
    channelId: "channel",
    authorId: "author",
    content: "Clip",
    createdAt: 1,
    mentions: [],
    participants: [],
    reactions: [],
    replyCount: 0,
    attachments: [
      { kind: "video" as const, url: "https://relay.test/clip.mp4" },
    ],
  };
  const message = (mediaSeekTo: number, request?: number) => (
    <ctx.conversation.ui.Message
      row={row}
      scope={scope}
      profile={undefined}
      day={false}
      retry={undefined}
      media={(url) => `/api/relay/media?url=${encodeURIComponent(url)}`}
      onOpenLink={() => false}
      mediaSeekTo={mediaSeekTo}
      {...(request !== undefined && { mediaSeekRequest: request })}
    />
  );
  function position() {
    const video = document.querySelector("video");
    if (!video) throw new Error("Expected a shown video");
    fireEvent.loadedMetadata(video);
    return video.currentTime;
  }
  return { message, play, position };
}

it("seeks a plugin video with or without a request number", () => {
  const { message, play, position } = pluginVideo("plugin-seek");
  const view = render(message(5));
  expect(position()).toBe(5);
  expect(play).toHaveBeenCalledTimes(1);

  view.rerender(message(12, 1));
  expect(position()).toBe(12);
  expect(play).toHaveBeenCalledTimes(2);
  view.rerender(message(12, 2));
  expect(position()).toBe(12);
  expect(play).toHaveBeenCalledTimes(3);

  const toggle = screen.getByRole("button", {
    name: "Hide video",
  });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(position()).toBe(0);
  expect(play).toHaveBeenCalledTimes(3);
});

it("keeps a plugin video hidden on remount until a new seek request", () => {
  const { message, play, position } = pluginVideo("plugin-hidden-seek");
  const view = render(message(12, 1));
  fireEvent.click(screen.getByRole("button", { name: "Hide video" }));
  view.rerender(null);
  view.rerender(message(12, 2));
  expect(screen.getByRole("button", { name: "Video" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  expect(view.container.querySelector("video")).toBeNull();
  expect(play).toHaveBeenCalledTimes(0);

  view.rerender(message(12, 3));
  expect(position()).toBe(12);
  expect(play).toHaveBeenCalledTimes(1);
});

function workingBubble(session: RelaySession) {
  const host = new Context();
  const connection = { session, generation: 1, scope: "test", status: "ready" };
  const panels = [{ inline: true }];
  const subscribe = () => () => {};
  host.provide("relay", { snapshot: () => connection, subscribe } as never);
  host.provide("panels", {
    snapshot: () => panels,
    subscribe,
    resolve: () => panels[0],
  } as never);
  const runtime = new PluginRuntime(host, async () => ({ apply() {} }));
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });
  const { TypingIndicator } = new ConversationService(host).ui;
  if (!TypingIndicator) throw new Error("Missing working indicator");
  return TypingIndicator;
}

it.each([
  { owner: "an owned", pubkey: agent, source: "telemetry" },
  { owner: "a non-owned", pubkey: "f".repeat(64), source: "typing" },
])(
  "the raised bubble loads the profile of $owner agent from $source",
  async ({ pubkey, source }) => {
    const f = fixture(pubkey);
    const Bubble = workingBubble(f.session);
    const view = render(
      <Bubble channelId="channel" threadRootId={root} agentPubkey={pubkey} />,
    );
    expect(f.ensure).not.toHaveBeenCalled();
    if (source === "telemetry")
      f.update(
        [],
        telemetry(telemetryTurn("work", `Scope: thread\nThread root: ${root}`)),
      );
    else f.update([entry(pubkey)]);
    if (source === "typing") expect(view.container).toBeEmptyDOMElement();
    expect(f.ensure).toHaveBeenCalledWith([pubkey], "background", {
      live: true,
    });
    f.publishProfile(pubkey, { name: "Finch", isAgent: true });
    expect(screen.getByRole("button", { name: /Finch working/ })).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Finch is working"),
    );
  },
);

it("limits the raised bubble and keyboard Stop to the selected agent and conversation", async () => {
  const f = fixture();
  const interrupt = vi.fn(() => new Promise<void>(() => {}));
  const Bubble = workingBubble({
    ...f.session,
    agentActivity: { ...f.session.agentActivity, interrupt },
  });
  const user = userEvent.setup();
  const request = {
    agent,
    channelId: "channel",
    scope: "test",
    messageId: "request",
    threadRootId: root,
    state: "working" as const,
    startedAt: 1,
    stoppable: true as const,
  };
  const work = { ...request, thread: true as const };
  const elsewhere = [
    { ...work, agent: other, messageId: "other" },
    { ...work, threadRootId: secondRoot, messageId: "sibling" },
    { ...work, channelId: "elsewhere", messageId: "unrelated" },
  ];
  f.update([], { local: elsewhere });
  const view = render(
    <Bubble channelId="channel" threadRootId={root} agentPubkey={agent} />,
  );
  expect(view.container).toBeEmptyDOMElement();
  f.update([entry(human)], { local: [...elsewhere, work] });
  const status = screen.getByRole("status");
  await waitFor(() => expect(status).toHaveTextContent(/^Agent is working$/));
  await user.tab();
  await user.tab();
  expect(screen.getByRole("button", { name: "Stop Agent" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(
    agent,
    "channel",
    "request",
  );
  expect(
    screen.getByRole("button", { name: /Agent stopping/ }),
  ).toHaveTextContent("Stopping…");
  expect(status).toHaveTextContent(/^Agent is stopping$/);
  f.update([], { local: elsewhere });
  expect(view.container).toBeEmptyDOMElement();
  view.rerender(<Bubble channelId="channel" agentPubkey={agent} />);
  expect(view.container).toBeEmptyDOMElement();
  const channelWork = {
    ...request,
    messageId: "channel-work",
    threadRootId: "channel-work",
  };
  f.update([], { local: [work, channelWork] });
  await user.click(screen.getByRole("button", { name: /^Stop Agent/ }));
  expect(interrupt).toHaveBeenLastCalledWith(agent, "channel", "channel-work");
});

function remoteBubble() {
  const f = fixture();
  const Bubble = workingBubble(f.session);
  const user = userEvent.setup();
  const interrupt = vi.fn(async () => true);
  const roster = { agents: [{ pubkey: agent, place: "elsewhere" }] };
  let allowed = false;
  const agents = {
    subscribe: () => () => {},
    snapshot: () => roster,
    interruptible: () => allowed,
    interrupt,
  } as unknown as Agents;
  const bubble = (threadRootId?: string) => (
    <AgentsContext.Provider value={agents}>
      <Bubble
        channelId="channel"
        threadRootId={threadRootId}
        agentPubkey={agent}
      />
    </AgentsContext.Provider>
  );
  return {
    f,
    user,
    bubble,
    interrupt,
    allowStop: () => {
      allowed = true;
    },
  };
}

it.each([
  { source: "live turn", liveRoot: root, context: "Scope: channel" },
  {
    source: "prompt",
    liveRoot: null,
    context: `Scope: thread\nThread root: ${root}`,
  },
])(
  "keeps Stop in the thread named by the $source over channel scope",
  async ({ liveRoot, context }) => {
    const { f, user, bubble, interrupt, allowStop } = remoteBubble();
    allowStop();
    const { turn, records } = telemetryTurn("work", context);
    f.update([], { turns: [{ ...turn, threadRootId: liveRoot }], records });
    const view = render(bubble());
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(bubble(root));
    await user.click(screen.getByRole("button", { name: "Stop Agent" }));
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(
      agent,
      { channelId: "channel", threadRootId: root },
      f.session.agentActivity,
    );
  },
);

it("offers remote Stop only with permission and never for another thread", async () => {
  const { f, user, bubble, interrupt, allowStop } = remoteBubble();
  f.update([entry(other), entry(agent, secondRoot)]);
  const view = render(bubble(root));
  expect(view.container).toBeEmptyDOMElement();
  f.update([entry(agent), entry(agent, secondRoot)]);
  const trigger = screen.getByRole("button", { name: /Agent working/ });
  // Local patch: a click opens the only request's Activity; hovering lists it.
  await user.hover(trigger);
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();
  allowStop();
  f.update([entry(agent), entry(agent, secondRoot)]);
  await user.hover(trigger);
  await user.click(screen.getByRole("button", { name: "Stop Agent" }));
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(
    agent,
    { channelId: "channel", threadRootId: root },
    f.session.agentActivity,
  );
  view.rerender(bubble());
  expect(view.container).toBeEmptyDOMElement();
  const unknown = telemetryTurn("unknown");
  const sibling = telemetryTurn(
    "sibling",
    `Scope: thread\nThread root: ${secondRoot}`,
  );
  f.update([], telemetry(unknown, sibling));
  expect(view.container).toBeEmptyDOMElement();
  f.update([{ pubkey: agent, channelId: "channel" }, entry(agent, secondRoot)]);
  // Local patch: typing at the top level says where to stop it.
  await user.hover(screen.getByRole("button", { name: /Agent working/ }));
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(screen.getByRole("button", { name: "Stop Agent" })).toBeVisible();

  f.update(
    [],
    telemetry(unknown, sibling, telemetryTurn("main", "Scope: channel")),
  );
  await user.click(screen.getByRole("button", { name: "Stop Agent" }));
  expect(interrupt).toHaveBeenCalledTimes(2);
  expect(interrupt).toHaveBeenLastCalledWith(
    agent,
    { channelId: "channel", threadRootId: null },
    f.session.agentActivity,
  );
});
