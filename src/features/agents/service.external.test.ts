import { bundledOwner } from "../../plugins/provenance";
import { registerAttention } from "./attention-command";
import type { AttentionSource } from "./attention-sources";
import type { Context } from "@deepseek-ai/cordis";
import { describe, expect, it, vi } from "vitest";
import type { Agent } from "./service";
import type { DecisionResult } from "../decisions/service";
import { NoticesService, type ShownNotice } from "../notices/service";
import {
  createDeviceSettings,
  type SettingValue,
} from "../../shared/device-settings";
import { bot, channel, event, other, sibling, viewer } from "./service-testing";
import { type Config, setup, showAttention } from "./service-setup";
import {
  runnerGate,
  settle,
  member,
  fakeJev,
  answered,
  sourceCommand,
  heldCommand,
  RETIRED_OWNER_TOOLS,
} from "./service.test-helpers";

vi.mock("../relay/events", async (original) => {
  const actual = await original<typeof import("../relay/events")>();
  const { proven } = await import("./service.test-mocks");
  return {
    ...actual,
    hasEventProof: (event: Parameters<typeof actual.hasEventProof>[0]) =>
      proven.has(event) || actual.hasEventProof(event),
  };
});
vi.mock("../solo/default-agent", async (original) => ({
  ...(await original<typeof import("../solo/default-agent")>()),
  clearDeletedDefaultAgent: vi.fn(async () => false),
  forgetDefaultAgent: vi.fn(),
}));
vi.mock("./community-config", async (original) => {
  const actual = await original<typeof import("./community-config")>();
  const { coordinators } = await import("./service.test-mocks");
  return {
    ...actual,
    communityConfig: (
      ...args: Parameters<typeof actual.communityConfig>
    ): ReturnType<typeof actual.communityConfig> =>
      coordinators.make
        ? Promise.resolve(
            coordinators.make(
              args[0].community,
              args[0].store,
              args[0].changed,
            ) as never,
          )
        : actual.communityConfig(...args),
  };
});
// Cleanup's channel step has its own coverage (relay-removal); here only its
// place in the order matters.
vi.mock("./relay-removal", async (actual) => {
  const { leaveChannels, records } = await import("./service.test-mocks");
  return {
    // The real archive step, over the fake community's archives.
    archiveAgent: (await actual<typeof import("./relay-removal")>())
      .archiveAgent,
    removeAgentFromChannels: leaveChannels,
    publishAgentRecord: records.publish,
    deleteAgentRecord: records.remove,
    removeRelayAgent: records.removeAgent,
  };
});
vi.mock("./agent-share", async () => {
  const { records } = await import("./service.test-mocks");
  return { unshare: records.unshare };
});

describe("full external agent access", () => {
  async function fixture(
    scopes: readonly import("./external-connection").ExternalScope[] = [
      "agent",
    ],
    options: Pick<
      NonNullable<Parameters<typeof setup>[0]>,
      "readFile" | "revision"
    > = {},
  ) {
    vi.stubEnv(
      "VITE_BUZZ_EXTERNAL_MCP_COMMUNITIES",
      "https://relay.example.test",
    );
    let mood: SettingValue = "calm";
    const write = vi.fn((next: SettingValue) => {
      mood = next;
    });
    const f = await setup({
      ...options,
      deviceSettings: createDeviceSettings([
        {
          key: "example.mood",
          description: "A mood.",
          schema: { type: "string", enum: ["calm", "busy"] },
          read: () => ({ value: mood }),
          write,
          subscribe: () => () => {},
        },
      ]),
    });
    Object.assign(f.session.agentChoices, {
      snapshot: () => ({ selectable: [{ pubkey: bot }] }),
      subscribe: () => () => {},
    });
    let handler: import("../host/service").McpHandler | undefined;
    const closed = runnerGate();
    f.ctx.provide("host", {
      serveMcp: async (receive: import("../host/service").McpHandler) => {
        handler = receive;
        return {
          url: "http://127.0.0.1:1234/mcp",
          headers: [],
          closed: closed.promise,
          close: async () => closed.resolve(),
        };
      },
    } as unknown as import("../host/service").Host);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
    const owner = f.ctx.extend({
      pluginOwner: bundledOwner({ id: "buzz.agents", revision: "one" }),
    });
    const server = await owner.agents.connectExternal(
      bot,
      new AbortController().signal,
      () => {},
      scopes,
    );
    const send = handler;
    if (!send) throw new Error("Missing external server handler");
    let id = 0;
    const message = (method: string, params: object = {}) =>
      send({ id: ++id, method, params }) as Promise<{
        result: {
          tools: { name: string }[];
          _meta: object;
          content: { text: string }[];
          isError?: true;
        };
      }>;
    const names = async () =>
      (await message("tools/list")).result.tools.map((tool) => tool.name);
    return {
      ...f,
      write,
      send,
      server,
      message,
      names,
      call: (name: string, args: object) =>
        message("tools/call", { name, arguments: args }),
      cleanup: async () => {
        await server.close();
        await f.ctx.fiber.dispose();
      },
    };
  }

  it("withholds local-run workspace filing from external connections", async () => {
    const f = await fixture();
    try {
      const names = await f.names();
      expect(names).toContain("settings_set");
      const publish = vi.spyOn(f.native, "publish");
      const discover = await f.call("workspace_list", {});
      expect(discover.result.isError).toBe(true);
      expect(discover.result.content[0]?.text).toBe(
        "Workspaces are unavailable on this host",
      );
      const create = await f.call("channel_create", {
        name: "Triage",
        visibility: "private",
        solo: true,
        members: [viewer],
        workspace: "work",
      });
      expect(create.result.isError).toBe(true);
      expect(create.result.content[0]?.text).toBe(
        "Workspaces are unavailable on this host",
      );
      expect(publish).not.toHaveBeenCalled();
    } finally {
      await f.cleanup();
    }
  });

  it("acts with the agent's run authority and follows plugins' tools", async () => {
    const f = await fixture();
    try {
      const tasks = f.ctx.extend({
        pluginOwner: Object.freeze({ id: "buzz.tasks", revision: "one" }),
      });
      const added = tasks.plugin({
        inject: ["agents"],
        apply: (plugin: Context) =>
          plugin.agents.addTool({
            name: "tasks_create",
            description: "Create a task.",
            inputSchema: { type: "object", properties: { title: {} } },
            call: async (_client, context, args) =>
              `created ${String(args.title)} ${JSON.stringify(context)}`,
          }),
      });
      await added;
      expect(await f.names()).toEqual(
        expect.arrayContaining([
          "send",
          "settings_set",
          "plugin_list",
          "tasks_create",
        ]),
      );
      expect(
        await f.call("settings_set", { key: "example.mood", value: "busy" }),
      ).not.toHaveProperty("result.isError");
      expect(f.write).toHaveBeenCalledExactlyOnceWith("busy");
      expect(await f.call("tasks_create", { title: "Ship" })).toHaveProperty(
        "result.content.0.text",
        "created Ship {}",
      );
      await added.dispose();
      expect(await f.names()).not.toContain("tasks_create");
      expect(await f.call("tasks_create", { title: "Ship" })).toHaveProperty(
        "result.isError",
        true,
      );
    } finally {
      await f.cleanup();
    }
  });

  it("ends a plugin tool's wait when the agent cancels that call or the connection closes", async () => {
    const f = await fixture();
    try {
      const started = runnerGate();
      let waiting = 0;
      const tasks = f.ctx.extend({
        pluginOwner: Object.freeze({ id: "buzz.tasks", revision: "one" }),
      });
      await tasks.plugin({
        inject: ["agents"],
        apply: (plugin: Context) =>
          plugin.agents.addTool({
            name: "tasks_wait",
            description: "Wait for its call to end.",
            inputSchema: { type: "object" },
            call: (client) =>
              new Promise((_, reject) => {
                const { signal } = client;
                if (!signal) reject(new Error("no signal"));
                else
                  signal.addEventListener("abort", () => reject(signal.reason));
                if (++waiting === 2) started.resolve();
              }),
          }),
      });
      const wait = (id: number) =>
        f.send({
          id,
          method: "tools/call",
          params: { name: "tasks_wait", arguments: {} },
        });
      const cancel = (requestId: number) =>
        f.send({ method: "notifications/cancelled", params: { requestId } });
      const first = wait(101);
      const second = wait(102);
      await started.promise;
      await cancel(999);
      await cancel(101);
      expect(await first).toMatchObject({
        id: 101,
        result: {
          isError: true,
          content: [{ text: "The agent cancelled this request" }],
        },
      });
      await f.server.close();
      await expect(second).rejects.toThrow("This agent connection has closed");
    } finally {
      await f.cleanup();
    }
  });

  it("lets a plugin's tool wait for its owner's answer to a notice, which the agent's cancel withdraws", async () => {
    const f = await fixture();
    try {
      const notices = new NoticesService(f.ctx);
      const files = f.ctx.extend({
        pluginOwner: Object.freeze({ id: "example.files", revision: "one" }),
      });
      await files.plugin({
        inject: ["agents"],
        apply: (plugin: Context) =>
          plugin.agents.addTool({
            name: "files_delete",
            description: "Delete a file, once the owner allows it.",
            inputSchema: { type: "object" },
            async call(client) {
              const answer = await plugin.reflect.get("notices")?.show(
                {
                  title: "Let Echo delete a.txt?",
                  actions: [{ id: "once", label: "Allow once" }],
                },
                { signal: client.signal },
              );
              return `answered ${answer}`;
            },
          }),
      });
      const shown = () =>
        new Promise<ShownNotice>((resolve) => {
          const stop = notices.subscribe(() => {
            const [notice] = notices.snapshot();
            if (notice) {
              stop();
              resolve(notice);
            }
          });
        });
      const asked = shown();
      const call = f.call("files_delete", {});
      const notice = await asked;
      expect(notices.snapshot()).toHaveLength(1);
      expect(notice).toMatchObject({
        title: "Let Echo delete a.txt?",
        plugin: "example.files",
      });
      notice.pick("once");
      expect((await call).result).toMatchObject({
        content: [{ text: "answered once" }],
      });
      expect(notices.snapshot()).toEqual([]);
      const reasked = shown();
      const cancelled = f.send({
        id: 901,
        method: "tools/call",
        params: { name: "files_delete", arguments: {} },
      });
      await reasked;
      expect(notices.snapshot()).toHaveLength(1);
      await f.send({
        method: "notifications/cancelled",
        params: { requestId: 901 },
      });
      expect(notices.snapshot()).toEqual([]);
      await cancelled;
    } finally {
      await f.cleanup();
    }
  });

  it("neither lists nor runs the retired owner-read tools", async () => {
    vi.stubEnv("VITE_BUZZ_OWNER_MCP_COMMUNITIES", "https://relay.example.test");
    const f = await fixture(["agent"], { revision: "bundled" });
    try {
      const names = await f.names();
      expect(names).toContain("send");
      const read = vi.spyOn(f.session, "read");
      const remote = vi.spyOn(f.session, "readRemote");
      for (const name of RETIRED_OWNER_TOOLS) {
        expect(names).not.toContain(name);
        const reply = await f.call(name, { channel: "private" });
        expect(reply.result.isError).toBe(true);
        expect(reply.result.content[0]?.text).toContain(`No tool ${name}`);
      }
      // Background sync may read; none of it reads the owner-only channel.
      expect(
        JSON.stringify([...read.mock.calls, ...remote.mock.calls]),
      ).not.toContain('"private"');
    } finally {
      await f.cleanup();
      vi.unstubAllEnvs();
    }
  });

  it("reads the agent's memory, and files only where its type reads them", async () => {
    const f = await fixture();
    try {
      f.memories.set(bot, "Ship on Fridays.");
      f.memories.set(sibling, "Another agent's memory.");
      const reply = await f.call("mem_get", { slug: "core" });
      expect(reply.result.content[0]?.text).toContain("Ship on Fridays.");
      expect(reply.result.content[0]?.text).not.toContain("Another agent");
      // The echo type reads no files outside its turns: its native refusal.
      expect(
        await f.call("send", {
          channel,
          text: "x",
          audience: "everyone",
          files: ["/etc/hosts"],
        }),
      ).toHaveProperty(
        "result.content.0.text",
        "This agent cannot read /etc/hosts",
      );
      expect(f.native.publish).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ kind: 9 }),
      );
    } finally {
      await f.cleanup();
    }
  });

  it("reads a file the way the agent's type does, in its saved workspace", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readFile = vi.fn(
      async (_agent: Agent<Config>, _path: string, signal: AbortSignal) => {
        await held;
        signal.throwIfAborted();
        return new TextEncoder().encode("notes");
      },
    );
    const f = await fixture(["agent"], { readFile });
    try {
      const sent = f.call("send", {
        channel,
        text: "Notes attached",
        audience: "everyone",
        files: ["notes.txt"],
      });
      await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
      const [agent, path, signal] = readFile.mock.calls[0] ?? [];
      expect(agent).toMatchObject({ key: bot, config: { reply: "ok" } });
      expect(path).toBe("notes.txt");
      expect(signal?.aborted).toBe(false);
      release();
      expect(await sent).not.toHaveProperty("result.isError");
      expect(f.native.upload).toHaveBeenCalled();
    } finally {
      release();
      await f.cleanup();
    }
    // Closing the connection cancels what it still reads.
    expect(readFile.mock.calls[0]?.[2].aborted).toBe(true);
  });

  it.each([false, true])(
    "hands off as the app without replaying self-posts (busy: %s)",
    async (busy) => {
      const root = "e".repeat(64);
      const f = await fixture();
      const active = runnerGate();
      f.native.query.mockImplementation(async (_member, filters) => {
        const [filter] = filters as { kinds?: number[]; ids?: string[] }[];
        if (filter?.kinds?.includes(39000))
          return [event("meta", { kind: 39000, tags: [["d", channel]] })];
        return filter?.ids?.includes(root) ? [event(root)] : [];
      });
      try {
        if (busy) {
          f.run.mockImplementationOnce(async () => active.promise);
          f.emit({
            events: [
              event("active", {
                pubkey: viewer,
                tags: [
                  ["h", channel],
                  ["p", bot],
                ],
              }),
            ],
            channelId: channel,
          });
          await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
        }
        const own = event("own-correction", {
          pubkey: bot,
          tags: [
            ["h", channel],
            ["p", bot],
            ["e", root, "", "reply"],
          ],
        });
        f.emit({ events: [own, own], channelId: channel });
        await settle();
        expect(f.run).toHaveBeenCalledTimes(busy ? 1 : 0);
        expect(
          await f.call("self_handoff", { channel, thread: root, text: "Look" }),
        ).toHaveProperty(
          "result.content.0.text",
          `Queued self-handoff to ${channel}, thread ${root}. No message was posted. Execution has not been confirmed.`,
        );
        if (busy) {
          await settle();
          expect(f.run).toHaveBeenCalledTimes(1);
        }
        active.resolve();
        const count = busy ? 2 : 1;
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(count));
        const { trigger } = f.run.mock.calls[count - 1]?.[0] ?? {};
        expect(trigger).toMatchObject({
          type: "plugin",
          from: { external: true },
          channel,
          root,
          text: "Look",
        });
        expect(trigger).not.toHaveProperty("plugin");
        expect(trigger).not.toHaveProperty("from.channel");
        f.emit({ events: [own], channelId: channel });
        await settle();
        expect(f.run).toHaveBeenCalledTimes(count);
      } finally {
        active.resolve();
        await f.cleanup();
      }
    },
  );

  it("grants an older narrow approval nothing until the owner approves full access", async () => {
    const f = await fixture(["read", "post", "create"]);
    try {
      expect((await f.message("tools/list")).result._meta).toEqual({
        "buzz/grantedScopes": [],
        "buzz/supportedScopes": ["agent"],
      });
      const published = f.native.publish.mock.calls.length;
      expect(
        await f.call("send", { channel, text: "x", audience: "everyone" }),
      ).toHaveProperty("result._meta.buzz/error", {
        code: "authorization_required",
        required_scopes: ["agent"],
      });
      expect(f.write).not.toHaveBeenCalled();
      expect(f.native.publish).toHaveBeenCalledTimes(published);
    } finally {
      await f.cleanup();
    }
  });
});

it.each(["return", "throw"])(
  "revokes source commands on %s without losing queued output",
  async (ending) => {
    const jev = fakeJev();
    let classify!: (result: DecisionResult) => void;
    jev.decide.mockImplementation(
      () =>
        new Promise((resolve) => {
          classify = resolve;
        }),
    );
    const { service, plugin, ctx, run, watching } = await setup({ jev });
    const kill = vi.fn(async () => {}),
      close = vi.fn(async () => {});
    ctx.provide("host", {
      spawn: async () => ({ ...(await heldCommand()), kill }),
      serveMcp: async () => ({
        url: "http://127.0.0.1/mcp",
        headers: [],
        closed: new Promise<void>(() => {}),
        close,
      }),
    } as unknown as import("../host/service").Host);
    let capability!: Parameters<AttentionSource["run"]>[0]["spawn"];
    let finish!: () => void;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    plugin.agents.addAttentionSource({
      id: "completion",
      run: async ({ spawn, emit }) => {
        capability = spawn;
        await spawn("command", {});
        emit("completed command output");
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        if (ending === "throw") throw new Error("producer failed after output");
      },
    });
    try {
      await service.create({ type: "example/echo", name: "Echo" });
      await service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/completion": {
            type: "source",
            provider: "example/completion",
            enabled: true,
            interest_id: "default",
            config: {},
            channel,
            classifier: {
              questions: {
                relevant: { question: "Relevant?", threshold: 0.5 },
              },
            },
          },
        },
      });
      await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledTimes(1));
      finish();
      await vi.waitFor(() => expect(kill).toHaveBeenCalledTimes(1));
      expect(close).toHaveBeenCalledTimes(1);
      await expect(capability("command", {})).rejects.toThrow(/abort/i);
      expect(run).not.toHaveBeenCalled();
      classify(answered(0.9));
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
        text: expect.stringContaining("completed command output"),
      });
    } finally {
      finish?.();
      await watching?.dispose();
      warning.mockRestore();
    }
  },
);

it.each([undefined, "d".repeat(64)])(
  "binds simultaneous source commands to their own agent, plugin and destination (root: %s)",
  async (root) => {
    const { Service } = await import("@deepseek-ai/cordis");
    const { service, ctx, native, watching } = await setup();
    const owners: (string | undefined)[] = [];
    const requests: import("../host/service").McpHandler[] = [];
    const spawned = vi.fn();
    const kills: ReturnType<typeof vi.fn>[] = [];
    class ScopedHost extends Service {
      constructor() {
        super(ctx, "host");
      }
      async serveMcp(handler: import("../host/service").McpHandler) {
        owners.push(this.ctx.pluginOwner?.id);
        requests.push(handler);
        return {
          url: "http://127.0.0.1/mcp",
          headers: [],
          close: async () => {},
          closed: new Promise<void>(() => {}),
        };
      }
      async spawn(
        process: string,
        options: import("../host/service").HostProcessOptions,
      ) {
        owners.push(this.ctx.pluginOwner?.id);
        if (process !== "declared") throw new Error("undeclared process");
        spawned(options);
        const kill = vi.fn(async () => {});
        kills.push(kill);
        return { ...(await heldCommand()), kill };
      }
    }
    new ScopedHost();
    const consumer = ctx.extend({
      pluginOwner: Object.freeze({ id: "consumer", revision: "one" }),
    });
    const inputs: Parameters<AttentionSource["run"]>[0][] = [];
    consumer.agents.addAttentionSource({
      id: "bound",
      run: async (input) => {
        inputs.push(input);
        await new Promise<void>((resolve) =>
          input.signal.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
      },
    });
    await service.create({ type: "example/echo", name: "Echo" });
    await service.create({ type: "example/echo", name: "Sib" });
    for (const pubkey of [bot, sibling])
      await service.save(pubkey, {
        attentionEnabled: true,
        attention: {
          "watch/bound": {
            type: "source",
            provider: "consumer/bound",
            enabled: true,
            interest_id: "default",
            config: {},
            channel,
            ...(root === undefined ? {} : { root }),
          },
        },
      });
    await vi.waitFor(() => expect(inputs).toHaveLength(2));
    for (const [i, input] of inputs.entries()) {
      await expect(input.spawn("undeclared", {})).rejects.toThrow(
        "undeclared process",
      );
      await expect(
        input.spawn("declared", { env: { BUZZ_AGENT: other } }),
      ).rejects.toThrow(/identity variables/);
      const owned = input.agent;
      Object.assign(input, {
        agent: other,
        watch: { ...input.watch, channel: "forged" },
      });
      await input.spawn("declared", {
        args: ["echo", "test"],
        ...({
          agent: other,
          channel: "forged",
          root: other,
          signal: new AbortController().signal,
          mcp: { url: "forged", headers: [] },
        } as object),
      });
      const handler = requests.at(-1);
      if (!handler) throw new Error("Missing command endpoint");
      await handler({
        id: 1,
        method: "tools/call",
        params: {
          name: "mem_set",
          arguments: { slug: `bound-${i}`, text: "own identity" },
        },
      });
      expect(native.remember).toHaveBeenCalledWith(
        member(owned),
        `mem/bound-${i}`,
        "own identity",
        expect.any(Number),
      );
      native.query.mockClear();
      const read = await handler({
        id: 2,
        method: "tools/call",
        params: { name: "read", arguments: {} },
      });
      expect(read).not.toHaveProperty("result.isError", true);
      expect(native.query).toHaveBeenCalledWith(
        member(owned),
        expect.arrayContaining([expect.objectContaining({ "#h": [channel] })]),
      );
      const filters = native.query.mock.calls.at(-1)?.[1];
      if (root === undefined) expect(filters?.[0]).not.toHaveProperty("#e");
      else expect(filters?.[0]).toHaveProperty("#e", [root]);
      expect(spawned.mock.calls[i]?.[0]).toMatchObject({
        args: ["echo", "test"],
        mcp: { url: "http://127.0.0.1/mcp" },
      });
    }
    expect(owners.every((owner) => owner === "consumer")).toBe(true);
    await watching?.dispose();
    await vi.waitFor(() =>
      expect(kills.every((kill) => kill.mock.calls.length === 1)).toBe(true),
    );
    for (const input of inputs)
      await expect(input.spawn("declared", {})).rejects.toThrow(/abort/i);
  },
);

it.each([
  ["stream", false],
  ["stream", true],
  ["solo", false],
  ["solo", true],
] as const)(
  "allows explicit command replies according to the %s destination (saved root: %s)",
  async (channelType, savedRoot) => {
    const { service, ctx, native, session } = await setup();
    const list = session.channels.list();
    vi.spyOn(session.channels, "list").mockReturnValue({
      ...list,
      channels: list.channels.map((row) =>
        row.id === channel ? { ...row, channelType } : row,
      ),
    });
    let request!: import("../host/service").McpHandler;
    ctx.provide("host", {
      spawn: heldCommand,
      serveMcp: async (handler: import("../host/service").McpHandler) => {
        request = handler;
        return {
          url: "http://127.0.0.1/mcp",
          headers: [],
          close: async () => {},
          closed: new Promise<void>(() => {}),
        };
      },
    } as unknown as import("../host/service").Host);
    const consumer = ctx.extend({
      pluginOwner: Object.freeze({ id: "consumer", revision: "one" }),
    });
    await service.create({ type: "example/echo", name: "Echo" });
    const root = "e".repeat(64);
    const process = await sourceCommand(service, consumer, {
      signal: new AbortController().signal,
      channel,
      ...(savedRoot ? { root } : {}),
    });
    native.query.mockResolvedValue([event(root, { tags: [["h", channel]] })]);
    native.publish.mockClear();
    try {
      const result = await request({
        id: 1,
        method: "tools/call",
        params: {
          name: "send",
          arguments: {
            text: "explicit thread reply",
            reply: root,
            audience: "everyone",
          },
        },
      });
      if (channelType === "solo") {
        expect(result).toHaveProperty("result.isError", true);
        expect(JSON.stringify(result)).toContain("top level");
        expect(native.publish).not.toHaveBeenCalled();
      } else {
        expect(result).not.toHaveProperty("result.isError", true);
        expect(native.publish).toHaveBeenCalledWith(
          member(bot),
          expect.objectContaining({
            kind: 9,
            tags: expect.arrayContaining([
              ["h", channel],
              ["e", root, "", "reply"],
            ]),
          }),
        );
      }
    } finally {
      await process.close();
    }
  },
);

it("registers Buzz-owned command sources with saved provider keys", async () => {
  const { service, plugin } = await setup();
  const core = plugin.extend({
    pluginOwner: { id: "buzz.agents", revision: "bundled" },
  });
  registerAttention({ agents: core.agents });
  plugin
    .extend({ pluginOwner: { id: "buzz.github", revision: "bundled" } })
    .agents.addAttentionSource({ id: "github-pr", run: async () => {} });
  expect(service.attentionProviders()).toEqual([
    expect.objectContaining({ provider: "attention/command", builtIn: true }),
    expect.objectContaining({ provider: "attention/github-pr", builtIn: true }),
  ]);
  core.agents.addAttentionSource({ id: "other", run: async () => {} });
  expect(service.attentionProviders()).toContainEqual({
    provider: "buzz.agents/other",
  });
  plugin.agents.addAttentionSource({ id: "command", run: async () => {} });
  expect(service.attentionProviders()).toContainEqual({
    provider: "example/command",
  });
  const external = plugin.extend({
    pluginOwner: { id: "attention", revision: "old" },
  });
  expect(() => registerAttention({ agents: external.agents })).toThrow(
    /built into Buzz/,
  );
});

it("presents a watch through its provider, and plainly when that fails", async () => {
  const { service, plugin } = await setup();
  const watch = {
    type: "source" as const,
    interest_id: "release",
    enabled: true,
    provider: "attention/github-pr",
    config: {},
  };
  const present = vi.fn((_watch: unknown, title: string) => ({
    type: `GitHub PR ${title}`,
  }));
  plugin
    .extend({ pluginOwner: { id: "buzz.github", revision: "bundled" } })
    .agents.addAttentionSource({
      id: "github-pr",
      present,
      run: async () => {},
    });
  expect(service.presentWatch(watch, "Release")).toEqual({
    type: "GitHub PR Release",
  });
  expect(
    service.presentWatch({ ...watch, provider: "example/other" }, "Release"),
  ).toBeUndefined();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  present.mockImplementation(() => {
    throw new Error("broken");
  });
  expect(service.presentWatch(watch, "Release")).toBeUndefined();
  warn.mockRestore();
});

it.each(["command"])(
  "starts a saved attention/%s watch after built-in registration",
  async (id) => {
    const { service, plugin, ctx, watching } = await setup();
    const spawn = vi.fn(async () => heldCommand());
    ctx.provide("host", {
      spawn,
      serveMcp: async () => ({
        url: "http://127.0.0.1/mcp",
        headers: [],
        closed: new Promise<void>(() => {}),
        close: async () => {},
      }),
    });
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/saved": {
          type: "source",
          provider: `attention/${id}`,
          interest_id: "default",
          enabled: true,
          config:
            id === "command"
              ? { command: ["printf", "hello"] }
              : { pr: "https://github.com/example/repo/pull/1" },
        },
      },
    });
    const core = plugin.extend({
      pluginOwner: { id: "buzz.agents", revision: "bundled" },
    });
    registerAttention(
      {
        agents:
          id === "command"
            ? core.agents
            : plugin.extend({
                pluginOwner: { id: "buzz.github", revision: "bundled" },
              }).agents,
      },
      ["command"],
    );
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(spawn).toHaveBeenCalledWith(
      "attention-command",
      expect.objectContaining({
        args:
          id === "command"
            ? ["printf", "hello"]
            : ["--interval", "60", "https://github.com/example/repo/pull/1"],
        env: {
          BUZZ_ATTENTION_COMMAND: JSON.stringify([
            bot,
            "buzz.agents",
            "command",
            "watch/saved",
            "attention-command",
          ]),
        },
        mcp: expect.objectContaining({ url: "http://127.0.0.1/mcp" }),
      }),
    );
    await watching?.dispose();
  },
);

it.each(["starting", "running", "refused", "refused after notification"])(
  "reconciles a command watch after a %s harness switch",
  async (state) => {
    const { service, plugin, ctx, native, watching } = await setup();
    const kill = vi.fn(async () => {});
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => {
      exit = resolve;
    });
    const starting = runnerGate();
    if (state !== "starting") starting.resolve();
    const spawn = vi.fn(heldCommand).mockImplementationOnce(async () => {
      await starting.promise;
      return { ...(await heldCommand()), exited, kill };
    });
    ctx.provide("host", {
      spawn,
      serveMcp: async () => ({
        url: "http://127.0.0.1/mcp",
        headers: [],
        closed: new Promise<void>(() => {}),
        close: async () => {},
      }),
    });
    plugin.agents.register({
      id: "replacement",
      title: "Replacement",
      defaults: () => ({ config: {} }),
      run: async () => {},
    });
    const core = plugin.extend({
      pluginOwner: { id: "buzz.agents", revision: "bundled" },
    });
    registerAttention({ agents: core.agents });
    try {
      await service.create({ type: "example/echo", name: "Echo" });
      await service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/saved": {
            type: "source",
            provider: "attention/command",
            interest_id: "default",
            enabled: true,
            config: { command: ["check"] },
          },
        },
      });
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      const watch = service.find(bot)?.attention["watch/saved"];

      if (state === "refused" || state === "refused after notification") {
        const entered = runnerGate();
        const change = runnerGate();
        native.setType.mockImplementationOnce(async () => {
          entered.resolve();
          await change.promise;
        });
        const result = expect(
          service.retype(bot, "example/replacement"),
        ).rejects.toThrow("Switch refused");
        await entered.promise;
        try {
          if (state === "refused after notification")
            await service.saveTeam({
              name: "Crew",
              instructions: "",
              members: [bot],
            });
        } finally {
          change.reject(new Error("Switch refused"));
          await result;
        }
        await settle();
        expect(service.find(bot)?.type).toBe("example/echo");
        expect(kill).not.toHaveBeenCalled();
        expect(spawn).toHaveBeenCalledTimes(1);
        return;
      }

      await service.retype(bot, "example/replacement");

      starting.resolve();
      expect(service.find(bot)?.attention["watch/saved"]).toBe(watch);
      await vi.waitFor(() => expect(kill).toHaveBeenCalledTimes(1));
      await settle();
      expect(spawn).toHaveBeenCalledTimes(1);
      exit(null);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    } finally {
      starting.resolve();
      exit(null);
      await watching?.dispose();
    }
  },
);

it.each(["spawn", "exit"])(
  "retains a saved command watch after %s failure and retries when re-enabled",
  async (failure) => {
    const { service, plugin, ctx, run, watching } = await setup();
    let attention = watching;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spawn = vi.fn(async (_id, options) => {
      if (failure === "spawn") throw new Error("program unavailable");
      options.onStderr?.("gh: network unavailable\n");
      return { ...(await heldCommand()), exited: Promise.resolve(1) };
    });
    ctx.provide("host", {
      spawn,
      serveMcp: async () => ({
        url: "http://127.0.0.1/mcp",
        headers: [],
        closed: new Promise<void>(() => {}),
        close: async () => {},
      }),
    });
    const core = plugin.extend({
      pluginOwner: { id: "buzz.agents", revision: "bundled" },
    });
    registerAttention({ agents: core.agents });
    try {
      await service.create({ type: "example/echo", name: "Echo" });
      await service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/saved": {
            type: "source",
            provider: "attention/command",
            interest_id: "default",
            enabled: true,
            channel,
            config: { command: ["check"] },
          },
        },
      });
      await vi.waitFor(() =>
        expect(warning).toHaveBeenCalledWith(
          "Attention source attention/command failed",
          expect.any(Error),
        ),
      );
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
        text: expect.stringContaining(
          failure === "spawn"
            ? "program unavailable"
            : "gh: network unavailable",
        ),
      });
      expect(service.find(bot)?.attention["watch/saved"]).toBeDefined();
      expect(service.find(bot)?.sourceRuns?.["watch/saved"]).toBeUndefined();
      await watching?.dispose();
      attention = showAttention(ctx, "two");
      await attention;
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    } finally {
      await attention?.dispose();
      warning.mockRestore();
    }
  },
);

it("lets an installed harness dispatch only its own hooks through the plugin API", async () => {
  const { plugin, ctx, type } = await setup();
  plugin.agents.register({
    ...type,
    id: "hooked",
    hooks: { events: ["BeforeTool"] },
  });
  const input = { tool: "shell" };
  const context = { agent: "agent", session: "session" };
  const calls: string[] = [];
  const scope = ctx.extend({
    pluginOwner: {
      id: "policy",
      revision: "one",
      agentHooks: ["example/hooked"],
    },
  });
  const fiber = scope.plugin((policy) => {
    policy.agents.registerHook({
      id: "later",
      harness: "example/hooked",
      event: "BeforeTool",
      run: () => {
        calls.push("later");
        return { denied: true };
      },
    });
    policy.agents.registerHook({
      id: "first",
      harness: "example/hooked",
      event: "BeforeTool",
      run: (value, facts) => {
        expect(value).toBe(input);
        expect(facts).toEqual(context);
        calls.push("first");
        return {};
      },
    });
  });
  await fiber.await();
  const options = {
    accepts: (value: unknown) =>
      !!value && typeof value === "object" && "denied" in value,
    milliseconds: 1000,
    compose: (output: unknown, pluginId: string) => ({ output, pluginId }),
  };
  try {
    await expect(
      plugin.agents.dispatchHook(
        "example/hooked",
        "BeforeTool",
        input,
        context,
        options,
      ),
    ).resolves.toEqual({ output: { denied: true }, pluginId: "policy" });
    expect(calls).toEqual(["first", "later"]);
    expect(() =>
      scope.agents.dispatchHook(
        "example/hooked",
        "BeforeTool",
        input,
        context,
        options,
      ),
    ).toThrow(/own agent types/);
    expect(() =>
      ctx.agents.dispatchHook(
        "example/hooked",
        "BeforeTool",
        input,
        context,
        options,
      ),
    ).toThrow(/own agent types/);
  } finally {
    await fiber.dispose();
  }
  await expect(
    plugin.agents.dispatchHook(
      "example/hooked",
      "BeforeTool",
      input,
      context,
      options,
    ),
  ).resolves.toBeUndefined();
  await ctx.fiber.dispose();
});

it("reports unsupported hooks when their harness registers later", async () => {
  const { plugin, ctx, type } = await setup();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fiber = ctx
    .extend({
      pluginOwner: {
        id: "policy",
        revision: "one",
        agentHooks: ["example/later"],
      },
    })
    .plugin((policy) => {
      policy.agents.registerHook({
        id: "unsupported",
        harness: "example/later",
        event: "Missing",
        run: () => undefined,
      });
    });
  await fiber.await();
  try {
    plugin.agents.register({
      ...type,
      id: "later",
      hooks: { events: ["BeforeTool"] },
    });
    expect(warning).toHaveBeenCalledWith(
      "Unsupported agent hook",
      "policy/unsupported",
      "example/later",
      "Missing",
    );
  } finally {
    warning.mockRestore();
    await fiber.dispose();
    await ctx.fiber.dispose();
  }
});
