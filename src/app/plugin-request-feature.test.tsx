// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationTab } from "../bundled/channels/ConversationTab";
import { composerDOMFixture } from "../features/messages/composer-testing";
import {
  stubThreadLayout,
  threadSession,
} from "../features/messages/thread-panel-testing";
import { createRelaySession } from "../features/relay/session";
import { ConversationService } from "../features/conversation/service";
import { MessageRow } from "../features/messages/MessageRow";
import { foldMessages } from "../features/relay/fold";
import { keypair, message } from "../features/relay/testing";
import {
  createPluginInstallCore,
  createPluginInstallRequests,
  createPluginInstallerService,
} from "../plugins/installer";
import { type BundledPlugin, createPluginManager } from "../plugins/manager";
import { bundledOwner } from "../plugins/provenance";
import { PLUGIN_REQUEST_REVIEWER } from "../plugins/review-access";
import * as feature from "./plugin-request-feature";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  cleanup();
  for (const dispose of cleanups.splice(0)) await dispose();
  localStorage.removeItem("buzzodz.plugins.v1");
  vi.restoreAllMocks();
});

// The manifest of https://github.com/example-org/buzz-plugin-browser, installed
// but off, so an agent asks to enable it.
const browser = {
  id: "example.browser",
  name: "Browser",
  apiVersion: 1 as const,
  description: "Open HTTP(S) links in Buzz's side panel.",
};
const miniApps = {
  id: "local.mini-apps",
  name: "Mini apps",
  apiVersion: 1 as const,
};
const agentKey = keypair();
const reason = "Open the staging site you linked";

/** The conversation service as a plugin sees it: bundled or not. */
async function conversationFor(ctx: Context, bundled: boolean) {
  const owner = { id: "example.reader", revision: "1" };
  let conversation: Context["conversation"] | undefined;
  await ctx
    .extend({ pluginOwner: bundled ? bundledOwner(owner) : owner })
    .plugin({
      inject: ["conversation"],
      apply: (scope: Context) => {
        conversation = scope.conversation;
      },
    })
    .await();
  if (!conversation) throw new Error("No conversation");
  return conversation;
}

async function setup(extra: BundledPlugin[] = []) {
  const ctx = new Context();
  ctx.provide("relay", { snapshot: () => ({ status: "idle" }) });
  const plugins = createPluginManager(ctx, {
    bundled: [
      {
        manifest: { ...browser, id: "example.notes", name: "Notes" },
        module: { apply() {} },
        enabledByDefault: false,
      },
      {
        manifest: browser,
        module: { apply() {} },
        enabledByDefault: false,
      },
      {
        manifest: miniApps,
        module: {
          inject: ["conversation"],
          apply(ctx: Context) {
            ctx.conversation.registerCodeBlock({
              id: "mini-app",
              title: "Mini app",
              matches: (language) => language === "mini-app",
              component: () => <p>Running</p>,
            });
          },
        },
        enabledByDefault: false,
      },
    ],
    builtIn: [
      ...extra,
      {
        manifest: {
          id: PLUGIN_REQUEST_REVIEWER,
          name: "Plugin requests",
          apiVersion: 1,
        },
        module: feature,
      },
    ],
  });
  const installRequests = createPluginInstallRequests();
  createPluginInstallerService(ctx, {
    core: createPluginInstallCore({
      plugins,
      requests: installRequests,
      openPlugins: async () => ({ status: "opened" }),
    }),
  });
  new ConversationService(ctx);
  cleanups.push(async () => {
    await plugins.dispose();
    await ctx.fiber.dispose();
  });
  await waitFor(() =>
    expect(plugins.snapshot().configuration.status).toBe("ready"),
  );
  const agent = plugins.requests.forAgent({
    pubkey: agentKey.pubkey,
    name: "Builder",
  });
  const { requestId } = await agent.request({
    action: "enable",
    id: browser.id,
    reason,
  });
  const post = message(
    agentKey,
    "chan",
    `Requested: enable Browser — ${reason}`,
    10,
    [["plugin-request", requestId]],
  );
  return { ctx, plugins, agent, requestId, installRequests, post };
}

async function mount() {
  const fixture = await setup();
  const { ctx, post } = fixture;
  const [row] = foldMessages("chan", "relay", [post]);
  if (!row) throw new Error("No message");
  render(
    <MessageRow
      row={row}
      extensions={await conversationFor(ctx, true)}
      day={false}
      retry={undefined}
      profile={undefined}
      media={() => undefined}
      onOpenLink={() => false}
    />,
  );
  return { ...fixture, row };
}

it("draws the request in its message and applies the change the owner confirms there", async () => {
  const { plugins, agent, requestId, installRequests } = await mount();
  const card = await screen.findByRole("region", {
    name: "Plugin request: Browser",
  });
  expect(within(card).getByText(`Builder: ${reason}`)).toBeVisible();
  fireEvent.click(within(card).getByRole("button", { name: "Review Browser" }));
  const dialog = await screen.findByRole("dialog", { name: "Enable Browser?" });
  // A plugin's own install request cannot open a second review over this one.
  const source = {
    repository: "https://github.com/example-org/buzz-plugin-browser",
    reference: "main",
  };
  await expect(
    installRequests.request(source, { id: "other", name: "Other" }),
  ).resolves.toBe("unavailable");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Enable plugin" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(
    await screen.findByText("Enabled", { selector: '[role="status"]' }),
  ).toBeVisible();
  const { configuration } = plugins.snapshot();
  expect(
    configuration.status === "ready" &&
      configuration.catalog.plugins.find(
        (item) => item.manifest.id === browser.id,
      )?.enabled,
  ).toBe(true);
  expect(agent.status(requestId).state).toBe("approved");
  const waiting = installRequests.request(source, { id: "o", name: "O" });
  expect(installRequests.snapshot()).toBeDefined();
  installRequests.settle(installRequests.snapshot()?.id ?? 0, "cancelled");
  await waiting;
});

it("keeps the request card, which holds the plugin manager, out of what other plugins read", async () => {
  const { ctx, row } = await mount();
  await screen.findByRole("region", { name: "Plugin request: Browser" });
  const ids = async (bundled: boolean) =>
    (await conversationFor(ctx, bundled)).messages
      .snapshot()
      .map((entry) => entry.id);
  expect(await ids(false)).not.toContain("plugin-request");
  const wrapped = await conversationFor(ctx, false);
  const Body = wrapped.ui.MessageBody;
  const preview = render(
    <Body row={row} media={() => undefined} onOpenLink={() => false} />,
  );
  expect(
    within(preview.container).queryByRole("button", { name: /Review/ }),
  ).toBeNull();
  expect(preview.container).toHaveTextContent(row.content);
  // Nor through the service unwrapped from its caller's context.
  const unwrapped = Reflect.get(
    wrapped,
    Symbol.for("cordis.original"),
  ) as typeof wrapped;
  expect(unwrapped.messages.snapshot().map((entry) => entry.id)).not.toContain(
    "plugin-request",
  );
});

it("offers to turn on Mini apps where a message holds one, in place of its code", async () => {
  const { ctx } = await mount();
  const [row] = foldMessages("chan", "relay", [
    message(agentKey, "chan", "```mini-app\n<p>Hello</p>\n```", 1),
  ]);
  if (!row) throw new Error("No message");
  render(
    <MessageRow
      row={row}
      extensions={await conversationFor(ctx, true)}
      day={false}
      retry={undefined}
      profile={undefined}
      media={() => undefined}
      onOpenLink={() => false}
    />,
  );
  expect(await screen.findByText("This is a mini app")).toBeVisible();
  expect(screen.queryByText("<p>Hello</p>")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Turn on Mini apps" }));
  expect(await screen.findByText("Running")).toBeVisible();
  expect(screen.queryByText("This is a mini app")).toBeNull();
});

composerDOMFixture();
stubThreadLayout();

it.each(["conversation", "thread"] as const)(
  "shows only waiting requests in a replaced %s and returns focus as they settle",
  async (kind) => {
    // Registration ids are local to each plugin. A different renderer can
    // have the same id and appear first in the bundled reader.
    const { ctx, plugins, agent, requestId, post } = await setup([
      {
        manifest: { id: "example.other", name: "Other", apiVersion: 1 },
        module: {
          inject: ["conversation"],
          apply(ctx) {
            ctx.conversation.registerMessage({
              id: "plugin-request",
              title: "Other",
              matches: () => false,
              component: () => <p>Other renderer</p>,
            });
          },
        },
      },
    ]);
    const other = keypair();
    const helper = plugins.requests.forAgent({
      pubkey: other.pubkey,
      name: "Helper",
    });
    const notes = await helper.request({
      action: "enable",
      id: "example.notes",
      reason: "Take notes",
    });
    const rows = foldMessages("chan", "relay", [
      // Exercise both orders so neither the first nor the last author wins.
      message(agentKey, "chan", "Forged notes", 9, [
        ["plugin-request", notes.requestId],
      ]),
      post,
      message(other, "chan", "Forged", 11, [["plugin-request", requestId]]),
      message(other, "chan", "Notes", 12, [
        ["plugin-request", notes.requestId],
      ]),
      // Both requests have left the workspace body's eight-row preview.
      ...Array.from({ length: 8 }, (_, i) =>
        message(other, "chan", "Later", 13 + i),
      ),
    ]);
    // A writable channel returns focus to its editor. A read-only
    // thread has only the conversation itself to receive focus.
    const owner = createRelaySession(
      kind === "thread"
        ? null
        : {
            viewer: keypair().pubkey,
            relayAuthor: keypair().pubkey,
            media: () => undefined,
            query: async () => [],
            writer: {
              kinds: [9],
              sign: async () => post,
              publish: async () => {},
            },
          },
      { outboxStorage: { load: () => [], save() {} } },
    );
    const { session } = owner;
    const window = {
      ...session.channels.window("chan"),
      status: "ready" as const,
      rows,
    };
    const [root] = foldMessages("chan", "relay", [
      message(other, "chan", "Plan", 1),
    ]);
    if (!root) throw new Error("Missing root");
    const replies = rows.map((row) => ({
      ...row,
      threadRootId: root.id,
      replyParentId: root.id,
    }));
    const thread = threadSession(replies);
    thread.setRoot(root);
    const reader = {
      ...session,
      thread: thread.session.thread,
      channels: { ...session.channels, window: () => window, ensure() {} },
    };
    cleanups.push(async () => owner.dispose());
    const extensions = await conversationFor(ctx, true);
    const tab = (replace: boolean) => (
      <ConversationTab
        active
        tab={
          kind === "thread"
            ? {
                id: kind,
                kind,
                channelId: "chan",
                messageId: root.id,
                rootId: root.id,
              }
            : { id: kind, kind, channelId: "chan" }
        }
        body={replace ? () => <p>Outline</p> : undefined}
        session={reader}
        scope="test"
        channel={{ id: "chan", name: "Plan" }}
        extensions={extensions}
        openLink={() => false}
        canOpenLink={() => false}
        openThread={() => {}}
        close={() => {}}
      />
    );
    const view = render(tab(kind !== "thread"));
    if (kind === "thread") {
      // Chat renders just one inline card while the request is still pending.
      expect(
        await screen.findByRole("button", { name: "Review Browser" }),
      ).toBeVisible();
      view.rerender(tab(true));
    }
    const decline = await screen.findByRole("button", {
      name: "Decline Notes",
    });
    expect(screen.queryByText("Forged")).toBeNull();
    expect(
      screen.getAllByRole("region", { name: /Plugin request/ }),
    ).toHaveLength(2);
    const declineNotes = () => {
      decline.focus();
      fireEvent.click(decline);
      expect(helper.status(notes.requestId).state).toBe("declined");
      expect(
        screen.queryByRole("region", { name: /Plugin request: Notes/ }),
      ).toBeNull();
    };
    // A held Enter must never activate the next request's Decline button.
    if (kind === "conversation") {
      declineNotes();
      expect(
        screen.getByRole("region", { name: "Waiting requests" }),
      ).toHaveFocus();
    }
    const review = screen.getByRole("button", { name: "Review Browser" });
    review.focus();
    fireEvent.click(review);
    const dialog = await screen.findByRole("dialog");
    if (kind === "thread") {
      // Another post for the same request must leave the review open.
      const original = replies.find((row) => row.id === post.id);
      if (!original) throw new Error("Missing request");
      thread.update([...replies, { ...original, id: "repeat", createdAt: 30 }]);
      expect(dialog).toBeVisible();
    }
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enable plugin" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(agent.status(requestId).state).toBe("approved");
    if (kind === "thread") {
      await waitFor(() =>
        expect(
          screen.getByRole("region", { name: "Waiting requests" }),
        ).toHaveFocus(),
      );
      declineNotes();
    }
    expect(screen.getByText("Outline")).toBeVisible();
    expect(screen.queryByRole("region", { name: /Plugin request/ })).toBeNull();
    await waitFor(() =>
      expect(
        kind === "thread"
          ? screen.getByRole("region", { name: "Conversation in Plan" })
          : screen.getByRole("textbox"),
      ).toHaveFocus(),
    );
  },
);
