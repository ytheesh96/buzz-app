import { createHuddleVoices } from "../huddle/voice";
import type { RelayData } from "../relay/service";
import { bundledOwner } from "../../plugins/provenance";
import { createHash } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "nostr-tools/utils";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetDefaultAgent } from "../solo/default-agent";
import type { AgentConfigStore, Subject } from "./agent-config";
import { artifactTemplate } from "./agent-config-artifacts";
import { type ConfigAgent, fields } from "./community-config";
import { eventDto, type RelayEvent } from "../relay/events";
import { keypair, signed } from "../relay/testing";
import type { AgentIdentity } from "./native";
import {
  type Agent,
  type Agents,
  type AgentsService,
  type AgentType,
  type AgentVoiceSeat,
  fromOwner,
} from "./service";
import {
  bot,
  channel,
  dm,
  event,
  groupDm,
  other,
  sibling,
  steps,
  viewer,
} from "./service-testing";
import { onRecommended, setRuntimeRecommendation } from "./recommended";
import { type Config, setup } from "./service-setup";
import {
  DEPLOY,
  unfinishedDelete,
  settle,
  internals,
  published,
  ownerMessage,
  heard,
  mentionReads,
  nowSeconds,
} from "./service.test-helpers";
import { coordinators, leaveChannels, records } from "./service.test-mocks";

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

describe("an agent in several communities", () => {
  /** Its key in other.example.test, which is not its home. */
  const away = `${bot}@other.example.test`;
  const mention = (id: string) =>
    event(id, {
      pubkey: viewer,
      tags: [
        ["h", channel],
        ["p", bot],
      ],
    });
  /** Echo, created in relay.example.test and added to other.example.test. */
  async function joined(options: Parameters<typeof setup>[0] = {}) {
    const ready = await setup(options);
    const { service, select, second } = ready;
    await service.create({ type: "example/echo", name: "Echo" });
    select(second.origin);
    await vi.waitFor(() =>
      expect(service.joinable().map((agent) => agent.key)).toEqual([bot]),
    );
    const { agent } = await service.join(bot);
    return { ...ready, agent };
  }

  it("joins with the same key, shares its settings, and keeps its own attention and runs", async () => {
    const { service, native, run, emit, second, select, agent } =
      await joined();
    expect(agent).toMatchObject({
      key: away,
      pubkey: bot,
      relay: "wss://other.example.test",
      name: "Echo",
    });
    expect(native.create).toHaveBeenCalledOnce();
    expect(native.join).toHaveBeenCalledWith(
      bot,
      "wss://relay.example.test",
      "https://other.example.test",
      undefined,
    );
    expect(service.joinable()).toEqual([]);
    await expect(service.join(bot)).rejects.toThrow("Echo is already here");
    // It starts here with nothing to pay attention to.
    expect(service.find(bot)?.attention).toEqual({});
    await service.save(away, {
      config: { reply: "Shared." },
      attention: {
        "interest/here": { type: "interest", instructions: "Only here." },
      },
    });
    // Each community runs it as its own membership.
    second.emit({ events: [mention("there")] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.calls[0]?.[0].agent.key).toBe(away);
    expect(run.mock.calls[0]?.[0].config).toEqual({ reply: "Shared." });
    select("https://relay.example.test");
    const home = service.find(bot);
    expect(home?.key).toBe(bot);
    expect(home?.config).toEqual({ reply: "Shared." });
    expect(Object.keys(home?.attention ?? {}).sort()).toEqual([
      "interest/default",
      "watch/channel",
    ]);
    emit({ events: [mention("home")] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(run.mock.calls[1]?.[0].agent.key).toBe(bot);
    // A rename is the agent's, everywhere.
    await service.save(bot, { name: "Echo Two" });
    expect(native.rename).toHaveBeenCalledWith(bot, "Echo Two");
    expect(service.memberships(bot)).toEqual([
      { key: bot, origin: "https://relay.example.test", connected: true },
      { key: away, origin: "https://other.example.test", connected: true },
    ]);
  });

  it("signs a joined agent in to the community it joined, not its home", async () => {
    const { service, native, select } = await joined();
    native.publishProfile.mockClear();
    await service.ensure(bot);
    expect(native.publishProfile).toHaveBeenCalledOnce();
    expect(native.publishProfile.mock.calls[0]?.[0]).toMatchObject({
      pubkey: bot,
      relay: "wss://other.example.test",
    });
    select("https://relay.example.test");
    native.publishProfile.mockClear();
    await service.ensure(bot);
    expect(native.publishProfile.mock.calls[0]?.[0]).toMatchObject({
      pubkey: bot,
      relay: "wss://relay.example.test",
    });
  });

  describe("with config channels", () => {
    const home = "https://relay.example.test";
    const instructions = (community: string): Subject => ({
      owner: viewer,
      community,
      subject: bot,
      channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
      type: "buzz.agent.instructions",
    });
    const settings = (community: string): Subject => ({
      ...instructions(community),
      type: "buzz.agent.settings",
    });
    const revision = (text: string) =>
      finalizeEvent(
        {
          kind: 45010,
          created_at: 1,
          content: JSON.stringify({ version: 1, text }),
          tags: [["op", "create"]],
        },
        generateSecretKey(),
      ) as RelayEvent;
    const settingsFor = (agentType: string) =>
      finalizeEvent(
        {
          kind: 45010,
          created_at: 1,
          content: JSON.stringify({ version: 1, agentType, settings: {} }),
          tags: [["op", "create"]],
        },
        generateSecretKey(),
      ) as RelayEvent;
    /** Each community's config channels; home binds Echo's instructions in
     * its channel, with `head` as their confirmed copy, and its settings
     * too when they are `typed`'s. */
    function channels(head?: string, typed?: string) {
      const made = new Map<
        string,
        Record<
          "attach" | "remove" | "dispose" | "exclusive" | "save",
          ReturnType<typeof vi.fn>
        >
      >();
      coordinators.make = (community, store) => {
        const bound = new Map<string, unknown>();
        const config = {
          attach: vi.fn(async (agents: readonly { pubkey: string }[]) => {
            for (const { pubkey } of agents) {
              const subject = instructions(community);
              store.markBound(subject);
              if (head && !store.state(subject).head)
                store.applyRead(subject, store.capture(subject), {
                  kind: "head",
                  event: revision(head),
                });
              const side = settings(community);
              if (typed && !store.state(side).head) {
                store.markBound(side);
                store.applyRead(side, store.capture(side), {
                  kind: "head",
                  event: settingsFor(typed),
                });
              }
              bound.set(pubkey, {
                instructions: { mode: "synced", subject },
                ...(typed && { settings: { mode: "synced", subject: side } }),
              });
            }
          }),
          binding: (pubkey: string) => bound.get(pubkey),
          remove: vi.fn(async () => {}),
          exclusive: vi.fn((_: string, work: () => Promise<unknown>) => work()),
          // The relay's head, as a save installs it.
          save: vi.fn(async () => {
            const head = settingsFor("other/relay");
            const side = settings(community);
            store.applyRead(side, store.capture(side), {
              kind: "head",
              event: head,
            });
            return { settings: { status: "saved", head } };
          }),
          history: () => [],
          dispose: vi.fn(),
        };
        made.set(community, config);
        return config;
      };
      return made;
    }
    afterEach(() => {
      coordinators.make = undefined;
    });
    const awayOf = (f: { service: AgentsService }) =>
      f.service.snapshot().running.find((agent) => agent.key === away);

    it("binds its config channel only in its home community", async () => {
      const c = channels("home synced");
      const f = await joined();
      await vi.waitFor(() =>
        expect(c.get(home)?.attach).toHaveBeenCalledWith([
          expect.objectContaining({ pubkey: bot }),
        ]),
      );
      const there = c.get(f.second.origin);
      expect(there?.attach).toHaveBeenCalled();
      for (const [agents] of there?.attach.mock.calls ?? [])
        expect(agents).toEqual([]);
    });

    it("runs its membership elsewhere from home's confirmed copy while home is disconnected", async () => {
      const c = channels("home synced");
      const f = await joined();
      await vi.waitFor(() =>
        expect(awayOf(f)?.config).toMatchObject({
          instructions: "home synced",
        }),
      );
      // Home goes away; its config channels with it.
      f.leave(home);
      await vi.waitFor(() => expect(c.get(home)?.dispose).toHaveBeenCalled());
      f.second.emit({ events: [mention("there")] });
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      expect(f.run.mock.calls[0]?.[0].config).toMatchObject({
        instructions: "home synced",
      });
    });

    it("blocks its membership elsewhere when home bound its channel but nothing is confirmed", async () => {
      const c = channels();
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      f.leave(home);
      await vi.waitFor(() =>
        expect(awayOf(f)).toMatchObject({
          configProblem: "Waiting for this agent's config to sync",
        }),
      );
      expect(awayOf(f)?.config).not.toHaveProperty("instructions");
      f.second.emit({ events: [mention("there")] });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(f.run).not.toHaveBeenCalled();
    });

    it("blocks once it leaves its home, and its Delete archives home's config", async () => {
      const c = channels("home synced");
      const f = await joined();
      await vi.waitFor(() =>
        expect(awayOf(f)?.config).toMatchObject({
          instructions: "home synced",
        }),
      );
      await f.service.leave(bot);
      await vi.waitFor(() =>
        expect(awayOf(f)).toMatchObject({
          configProblem: "This agent left the community that keeps its config",
        }),
      );
      f.second.emit({ events: [mention("there")] });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(f.run).not.toHaveBeenCalled();
      // Home stays connected for its Delete, which archives it there.
      await f.service.remove(away);
      expect(c.get(home)?.remove).toHaveBeenCalledWith(
        bot,
        expect.any(AbortSignal),
      );
      expect(f.service.memberships(bot)).toEqual([]);
    });

    it("refuses Delete while its home's config coordinator isn't up, archiving and removing nothing", async () => {
      const c = channels("home synced");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      // Home reconnects, and its support check fails this time.
      coordinators.make = () => Promise.reject(new Error("unsupported"));
      f.connect(false);
      f.connect(true);
      await settle();
      await expect(f.service.remove(bot)).rejects.toThrow(
        unfinishedDelete("Its home community isn't connected."),
      );
      expect(c.get(home)?.remove).not.toHaveBeenCalled();
      expect(f.service.memberships(bot)).toHaveLength(2);
    });

    it("changes its type with no attach of its home's config in flight", async () => {
      const c = channels("home synced");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      f.ctx
        .extend({
          pluginOwner: Object.freeze({ id: "other", revision: "one" }),
        })
        .agents.register({
          id: "relay",
          title: "Relay",
          defaults: () => ({ config: {} }),
          run: vi.fn(),
        });
      await f.service.retype(bot, "other/relay");
      expect(c.get(home)?.exclusive).toHaveBeenCalledWith(
        bot,
        expect.any(Function),
      );
      expect(f.native.setType).toHaveBeenCalledWith(bot, "other/relay");
    });

    const relayType = (f: Awaited<ReturnType<typeof joined>>) =>
      f.ctx
        .extend({
          pluginOwner: Object.freeze({ id: "other", revision: "one" }),
        })
        .agents.register({
          id: "relay",
          title: "Relay",
          defaults: () => ({ config: {} }),
          run: vi.fn(),
        });

    it("attaches its config nowhere while its type changes, even where it comes up meanwhile", async () => {
      const c = channels("home synced");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      relayType(f);
      // Home reconnects, and its coordinator isn't up yet.
      const make = coordinators.make;
      let up: (() => void) | undefined;
      coordinators.make = (community, store) =>
        new Promise((resolve) => {
          up = () => resolve(make?.(community, store));
        });
      f.connect(false);
      f.connect(true);
      await vi.waitFor(() => expect(up).toBeDefined());
      let typed: (() => void) | undefined;
      const setType = f.native.setType.getMockImplementation();
      f.native.setType.mockImplementationOnce((...args) =>
        new Promise<void>((resolve) => {
          typed = resolve;
        }).then(() => setType?.(...args)),
      );
      const changing = f.service.retype(bot, "other/relay");
      await vi.waitFor(() => expect(typed).toBeDefined());
      up?.();
      await settle();
      const fresh = c.get(home);
      expect(fresh?.attach).toHaveBeenCalled();
      for (const [agents] of fresh?.attach.mock.calls ?? [])
        expect(agents).toEqual([]);
      typed?.();
      await changing;
      await vi.waitFor(() =>
        expect(fresh?.attach).toHaveBeenCalledWith([
          expect.objectContaining({ pubkey: bot, type: "other/relay" }),
        ]),
      );
    });

    it("saves its synced settings as the new type's before its type changes", async () => {
      const c = channels("home synced", "example/echo");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      relayType(f);
      const store = internals(f.service).configStore;
      const opened = store.state(settings(home)).head?.id;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await f.service.retype(bot, "other/relay");
      const save = c.get(home)?.save;
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ pubkey: bot, type: "other/relay" }),
        expect.anything(),
        { settings: opened },
      );
      expect(save?.mock.invocationCallOrder[0]).toBeLessThan(
        f.native.setType.mock.invocationCallOrder[0] ?? 0,
      );
      expect(f.service.find(bot)?.type).toBe("other/relay");
      // Its own new head isn't followed as another device's.
      await settle();
      expect(f.native.setType).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("uses the reviewed revision if the agent's settings change during retirement", async () => {
      const c = channels("home synced", "example/echo");
      let release!: () => void;
      const retiring = new Promise<void>((resolve) => {
        release = resolve;
      });
      const retire = vi.fn(() => retiring);
      const f = await joined({ retire });
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      relayType(f);
      const store = internals(f.service).configStore;
      const side = settings(home);
      const opened = store.state(side).head?.id;
      if (!opened) throw new Error("Missing reviewed settings");
      const retyping = f.service.retype(
        bot,
        "other/relay",
        { config: {} },
        { settings: opened },
      );
      const rejected = expect(retyping).rejects.toThrow(
        "settings changed while changing harnesses",
      );
      try {
        await vi.waitFor(() => expect(retire).toHaveBeenCalled());
        store.applyRead(side, store.capture(side), {
          kind: "head",
          event: settingsFor("example/echo"),
        });
      } finally {
        release();
      }
      await rejected;
      expect(c.get(home)?.save).not.toHaveBeenCalled();
      expect(f.native.setType).not.toHaveBeenCalled();
    });

    it("saves reviewed instructions as well as the new harness", async () => {
      const c = channels("home synced", "example/echo");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      relayType(f);
      const store = internals(f.service).configStore;
      const instructionsSide = instructions(home);
      const opened = {
        settings: store.state(settings(home)).head?.id ?? null,
        instructions: store.state(instructionsSide).head?.id ?? null,
      };
      const savedInstructions = revision("Reviewed instructions");
      const save = c.get(home)?.save;
      save?.mockImplementationOnce(async () => {
        store.applyRead(instructionsSide, store.capture(instructionsSide), {
          kind: "head",
          event: savedInstructions,
        });
        return { instructions: { status: "saved", head: savedInstructions } };
      });
      const config = { instructions: "Reviewed instructions" };
      await f.service.retype(bot, "other/relay", { config }, opened);
      expect(save).toHaveBeenNthCalledWith(1, expect.anything(), config, {
        instructions: opened.instructions,
      });
      expect(save).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ type: "other/relay" }),
        config,
        {
          settings: opened.settings,
        },
      );
      expect(f.service.find(bot)?.type).toBe("other/relay");
      expect(store.state(instructionsSide).head?.id).toBe(savedInstructions.id);
    });

    it("keeps the Automatic mark and tag in the synced settings when it follows the recommended harness", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      setRuntimeRecommendation({
        candidates: [
          { harness: "codex", model: "model-a", effort: "high", label: "A" },
          {
            harness: "goose",
            provider: "example",
            model: "model-b",
            effort: "high",
            label: "B",
          },
        ],
      });
      try {
        // Its settings' head is on Automatic, as the goose stand-in's.
        const head = (agentType: string) =>
          finalizeEvent(
            {
              kind: 45010,
              created_at: 1,
              content: JSON.stringify({
                version: 1,
                agentType,
                settings: {},
                preset: "recommended",
              }),
              tags: [["op", "create"]],
            },
            generateSecretKey(),
          ) as RelayEvent;
        const save = vi.fn(
          async (agent: ConfigAgent, _config: object, _base: unknown) => {
            const side = settings(home);
            const event = head(agent.type);
            live?.applyRead(side, live.capture(side), { kind: "head", event });
            return { settings: { status: "saved", head: event } };
          },
        );
        let live: AgentConfigStore | undefined;
        coordinators.make = (community, store) => {
          if (community === home) live = store;
          const bound = new Map<string, unknown>();
          return {
            attach: vi.fn(async (agents: readonly { pubkey: string }[]) => {
              if (community !== home) return;
              for (const { pubkey } of agents) {
                const side = settings(community);
                store.markBound(side);
                if (!store.state(side).head)
                  store.applyRead(side, store.capture(side), {
                    kind: "head",
                    event: head("example/goose"),
                  });
                bound.set(pubkey, {
                  settings: { mode: "synced", subject: side },
                });
              }
            }),
            binding: (pubkey: string) => bound.get(pubkey),
            remove: vi.fn(async () => {}),
            exclusive: vi.fn((_: string, work: () => Promise<unknown>) =>
              work(),
            ),
            save,
            history: () => [],
            dispose: vi.fn(),
          };
        };
        const f = await setup();
        for (const id of ["goose", "codex"])
          f.plugin.agents.register({
            id,
            title: id,
            defaults: () => ({ config: { reply: "" } }),
            adopt: (carry, saved) => ({
              ...saved,
              reply: carry.instructions ?? "",
            }),
            carry: ({ reply }) => (reply ? { instructions: reply } : {}),
            recommends: async () => true,
            syncedSettings: { schema: {}, withSynced: (config) => config },
            run: vi.fn(),
          } satisfies AgentType<Config>);
        // Its own config holds no mark: the synced head's is the agent's.
        await f.service.create({
          type: "example/goose",
          name: "Agent A",
          config: { reply: "Be kind." },
        });
        await vi.waitFor(() =>
          expect(f.service.find(bot)?.type).toBe("example/codex"),
        );
        expect(save).toHaveBeenCalledOnce();
        const [agent, config] = save.mock.calls[0] ?? [];
        expect(agent?.type).toBe("example/codex");
        expect(config).toEqual({ reply: "Be kind.", preset: "recommended" });
        // As the config channel publishes it: the mark and its tag.
        const body = fields("settings", agent as ConfigAgent, config as object);
        expect(body).toMatchObject({
          agentType: "example/codex",
          preset: "recommended",
        });
        expect(
          artifactTemplate({
            ...settings(home),
            d: "d",
            op: "update",
            prev: "p",
            title: "Agent settings",
            content: JSON.stringify(body),
          }).tags,
        ).toContainEqual(["preset", "recommended"]);
        expect(onRecommended(f.service.find(bot)?.config)).toBe(true);
      } finally {
        setRuntimeRecommendation(undefined);
      }
    });

    it("refuses a History revert of its settings while their head names another type", async () => {
      const c = channels("home synced", "example/echo");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      const config = c.get(home) as unknown as Record<string, unknown>;
      const revise = vi.fn();
      Object.assign(config, {
        history: () => [{ side: "settings" }],
        revise,
      });
      // Another device's type, which this device doesn't have to follow.
      const store = internals(f.service).configStore;
      const side = settings(home);
      store.applyRead(side, store.capture(side), {
        kind: "head",
        event: settingsFor("other/relay"),
      });
      const history = f.service.configHistory(bot);
      expect(history?.settingsProblem).toContain("another harness");
      await expect(
        history?.revise("settings", {} as never),
      ).resolves.toMatchObject({
        status: "refused",
        message: expect.stringContaining("other/relay"),
      });
      expect(revise).not.toHaveBeenCalled();
    });

    it("keeps its type when its synced settings can't be saved as the new one's", async () => {
      const c = channels("home synced", "example/echo");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      relayType(f);
      c.get(home)?.save.mockResolvedValueOnce({
        settings: { status: "conflict" },
      });
      await expect(f.service.retype(bot, "other/relay")).rejects.toThrow();
      expect(f.native.setType).not.toHaveBeenCalled();
      expect(f.service.find(bot)?.type).toBe("example/echo");
    });

    it("holds an automatic synced type change until every old membership runtime retires", async () => {
      const c = channels("home synced", "example/echo");
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const retire = vi.fn(async (_key: string) => held);
      const f = await joined({ retire });
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      relayType(f);
      const store = internals(f.service).configStore,
        side = settings(home);
      try {
        store.applyRead(side, store.capture(side), {
          kind: "head",
          event: settingsFor("other/relay"),
        });
        await vi.waitFor(() => expect(retire).toHaveBeenCalled());
        expect(f.native.setType).not.toHaveBeenCalled();
        expect(f.service.find(bot)?.type).toBe("example/echo");
      } finally {
        release();
      }
      await vi.waitFor(() =>
        expect(f.service.find(bot)?.type).toBe("other/relay"),
      );
      expect(retire.mock.calls.map((call) => call[0]).sort()).toEqual(
        [bot, away].sort(),
      );
      expect(f.native.setType).toHaveBeenCalledExactlyOnceWith(
        bot,
        "other/relay",
      );
      // Its settings already name it: nothing is saved again.
      expect(c.get(home)?.save).not.toHaveBeenCalled();
    });

    it("tries a type it couldn't take once more after a run, not on every change", async () => {
      const c = channels("home synced", "example/echo");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      relayType(f);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      f.native.setType.mockRejectedValueOnce(new Error("busy"));
      const store = internals(f.service).configStore;
      const side = settings(home);
      store.applyRead(side, store.capture(side), {
        kind: "head",
        event: settingsFor("other/relay"),
      });
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
      expect(f.service.find(bot)?.type).toBe("example/echo");
      await expect(
        f.service.save(bot, { name: "Echo Two" }),
      ).resolves.toBeUndefined();
      await settle();
      expect(f.native.setType).toHaveBeenCalledOnce();
      // A run of it ends.
      f.second.emit({ events: [mention("there")] });
      await vi.waitFor(() =>
        expect(f.service.find(bot)?.type).toBe("other/relay"),
      );
      expect(f.native.setType).toHaveBeenCalledTimes(2);
      warn.mockRestore();
    });

    it("stays unfinished when home reconnects while another community's departure is held", async () => {
      const c = channels("home synced");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      let departed: (() => void) | undefined;
      records.remove.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            departed = resolve;
          }),
      );
      // Home is shown, so it departs last.
      f.select(home);
      const removing = f.service.remove(bot);
      await vi.waitFor(() => expect(departed).toBeDefined());
      // Home reconnects meanwhile, and its coordinator isn't up yet.
      coordinators.make = () => new Promise(() => {});
      f.connect(false);
      f.connect(true);
      await settle();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      departed?.();
      await expect(removing).rejects.toThrow(
        unfinishedDelete(
          "It is still in relay.example.test. Its home's config coordinator isn't up.",
        ),
      );
      warn.mockRestore();
      expect(c.get(home)?.remove).not.toHaveBeenCalled();
      expect(f.service.memberships(bot)).toEqual([
        expect.objectContaining({ key: bot }),
      ]);
    });

    it("stays unfinished when it left its home and home's config can't be archived", async () => {
      const c = channels("home synced");
      const f = await joined();
      await vi.waitFor(() => expect(c.get(home)?.attach).toHaveBeenCalled());
      await f.service.leave(bot);
      c.get(home)?.remove.mockRejectedValueOnce(new Error("offline"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await expect(f.service.remove(away)).rejects.toThrow(
        unfinishedDelete("Its home community isn't connected."),
      );
      warn.mockRestore();
      expect(f.service.memberships(bot)).toHaveLength(1);
      await f.service.remove(away);
      expect(f.service.memberships(bot)).toEqual([]);
    });
  });

  it("catches up its mentions in each community by its pubkey, kept under that community's key", async () => {
    vi.useFakeTimers({ now: 1_000_000_000 });
    try {
      const { second, run } = await joined();
      // Past the second its mention checkpoint starts at.
      await vi.advanceTimersByTimeAsync(2_000);
      // Lost by the live subscription in the community it was added to.
      second.history.push(
        ownerMessage(channel, "lost there", nowSeconds(), [["p", bot]]),
      );
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(run.mock.calls[0]?.[0].agent.key).toBe(away);
      expect(heard(run)).toEqual(["lost there"]);
      expect(mentionReads(second.session).at(-1)).toMatchObject({
        "#p": [bot],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a community whose relay has no NIP-CL system channels", async () => {
    const { service, second } = await joined();
    Object.assign(second.session, { relayAuthor: "c".repeat(64) });
    // NIP-11 lacks nip-cl, so the relay store's findLabeled throws: such a
    // relay holds no system channel, so none to leave.
    Object.assign(second.session.channels, {
      channelIdentity: () => false,
      findLabeled: vi.fn(async () => {
        throw new Error(
          "This community's relay does not support channel labels or system channels yet.",
        );
      }),
    });
    await service.leave(away);
    expect(service.memberships(bot).map(({ key }) => key)).toEqual([bot]);
  });

  it("takes it out of its attention channel there when it leaves", async () => {
    const attention = "6a1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
    /** Leaves with the channel as given; a removal whose answer is lost
     * applies or not, as `applied` says. */
    const leave = async (
      options: { archived?: true; lost?: boolean; applied?: boolean } = {},
    ) => {
      const { service, second } = await joined();
      let change: object | undefined;
      let members = [viewer, bot];
      const run = vi.fn(async (_channel: string, next: object) => {
        change = next;
        if (!options.lost || options.applied)
          members = members.filter((key) => key !== bot);
      });
      Object.assign(second.session, {
        relayAuthor: "c".repeat(64),
        memberAdministration: {
          refresh: async () => {},
          snapshot: () => ({
            status: "ready",
            authority: { roles: { [bot]: "member", [viewer]: "owner" } },
            ...(change && {
              operation: {
                change,
                status: options.lost ? "uncertain" : "confirmed",
              },
            }),
          }),
          run,
        },
      });
      Object.assign(second.session.channels, {
        findLabeled: vi.fn(async () => [
          {
            id: attention,
            name: "Attention",
            channelType: "system",
            visibility: "private",
            creator: viewer,
            labels: ["agent-attention", bot],
            members,
            ...(options.archived && { archived: true }),
          },
        ]),
      });
      const left = service.leave(away);
      return { left, run };
    };
    const { left, run } = await leave();
    await left;
    // The channel and its records stay its owner's.
    expect(run).toHaveBeenCalledWith(attention, {
      pubkey: bot,
      expectedRole: "member",
      role: "remove",
    });
    // A removal whose answer was lost is decided by the roster.
    await (await leave({ lost: true, applied: true })).left;
    await expect((await leave({ lost: true })).left).rejects.toThrow(
      "Couldn't finish removing",
    );
    // An archived channel takes no member change, so it never blocks leaving.
    const archived = await leave({ archived: true });
    await archived.left;
    expect(archived.run).not.toHaveBeenCalled();
  });

  it("leaves one community and stays in its others, never its last, and comes back with its key", async () => {
    const { service, native, second, agent, plugin } = await joined();
    await service.save(agent.key, {
      attention: {
        "interest/here": { type: "interest", instructions: "Only here." },
      },
    });
    const thread = { channelId: channel, root: "e".repeat(64) };
    await plugin.agents.setConversationInstructions(away, thread, "Here.");
    steps.length = 0;
    await service.leave(away);
    // Its share there goes with it: nothing there lists it to unshare after.
    expect(steps).toEqual([
      "stop",
      "channels",
      "archive",
      "unshare",
      "record",
      "key",
      "forget",
    ]);
    expect(native.remove).toHaveBeenCalledWith(
      expect.objectContaining({
        pubkey: bot,
        relay: "wss://other.example.test",
      }),
    );
    expect(service.find(bot)).toBeUndefined();
    expect(service.memberships(bot)).toEqual([
      { key: bot, origin: "https://relay.example.test", connected: true },
    ]);
    expect(forgetDefaultAgent).not.toHaveBeenCalled();
    await expect(service.leave(bot)).rejects.toThrow(
      "This is Echo's last community. Delete it to remove it here.",
    );
    // Added again, it has the same key, is unarchived, and what it paid
    // attention to here is gone.
    const back = await service.join(bot);
    expect(back.agent.key).toBe(away);
    // Its conversations' instructions stayed here with them.
    await expect(
      plugin.agents.conversationInstructions(away, thread),
    ).resolves.toBe("Here.");
    expect(second.archives.request).toHaveBeenCalledWith(
      "unarchive",
      bot,
      expect.any(AbortSignal),
    );
    expect(service.find(bot)?.attention).toEqual({});
  });

  it("deletes from every community, the one shown last, and forgets one it could not reach", async () => {
    const { service, leave, select } = await joined();
    select("https://relay.example.test");
    leave("https://other.example.test");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(service.remove(bot)).rejects.toThrow(
      unfinishedDelete(
        "It is still in other.example.test. Its community isn't connected.",
      ),
    );
    warn.mockRestore();
    // It stays here, stopped, so the owner can give up on the other.
    expect(leaveChannels).not.toHaveBeenCalled();
    expect(service.find(bot)?.deleting).toBe(true);
    expect(service.memberships(bot)).toEqual([
      {
        key: bot,
        origin: "https://relay.example.test",
        connected: true,
        deleting: true,
      },
      {
        key: away,
        origin: "https://other.example.test",
        connected: false,
        deleting: true,
      },
    ]);
    await service.forget(away);
    expect(forgetDefaultAgent).not.toHaveBeenCalled();
    await service.remove(bot);
    expect(service.memberships(bot)).toEqual([]);
    expect(forgetDefaultAgent).toHaveBeenCalledWith(bot);
  });

  it("lets one copy of the app at a time take it out of a community", async () => {
    const identities: AgentIdentity[] = [];
    const { service } = await joined({ identities });
    // Another copy of the app, reading and writing the same native agents.
    const other = await setup({ identities });
    other.select(other.second.origin);
    await vi.waitFor(() => expect(other.service.find(bot)?.key).toBe(away));
    let release = () => {};
    leaveChannels.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const leaving = service.leave(away);
    await vi.waitFor(() => expect(leaveChannels).toHaveBeenCalledOnce());
    // Its Remove there meanwhile sends nothing to the community.
    await expect(other.service.leave(away)).rejects.toThrow(
      "Echo is being removed in another copy of the app. Try again once it's done.",
    );
    expect(leaveChannels).toHaveBeenCalledOnce();
    expect(other.native.remove).not.toHaveBeenCalled();
    release();
    await leaving;
    expect((await service.join(bot)).agent.key).toBe(away);
  });

  it("keeps its key in a community it joined after its home is left, in any copy of the app", async () => {
    const { service, select, second } = await setup({
      identities: [
        {
          pubkey: bot,
          relay: "wss://other.example.test",
          home: "wss://relay.example.test",
          owner: viewer,
          type: "example/echo",
          name: "Echo",
          deleted: false,
        },
      ],
    });
    select(second.origin);
    await vi.waitFor(() => expect(service.find(bot)?.key).toBe(away));
    expect(service.memberships(bot)).toEqual([
      { key: away, origin: "https://other.example.test", connected: true },
    ]);
  });

  it("stops it in a community it is still leaving, lists a rename there, then finishes leaving it", async () => {
    const { service, native, run, second } = await joined();
    second.emit({ events: [mention("there")] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const turn = run.mock.calls[0]?.[0].agent;
    // A reply waits on a chat its owner is still starting there.
    let land = () => {};
    vi.spyOn(second.session.channelWrites, "starting").mockImplementation(
      () => new Promise<void>((resolve) => (land = resolve)),
    );
    const waiting = turn?.publish({
      kind: 9,
      content: "Waiting",
      tags: [["h", channel]],
    });
    leaveChannels.mockRejectedValueOnce(new Error("offline"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(service.leave(away)).rejects.toThrow(
      "Couldn't finish removing Echo from other.example.test",
    );
    warn.mockRestore();
    // Shown there, stopped: its plugins stop it, and a turn still working
    // can't act as it.
    expect(service.find(bot)).toMatchObject({ key: away, deleting: true });
    expect(service.snapshot().running.map((agent) => agent.key)).toEqual([bot]);
    await expect(
      turn?.publish({ kind: 9, content: "Late", tags: [["h", channel]] }),
    ).rejects.toThrow();
    await expect(turn?.attention.show("interest/here")).rejects.toThrow();
    land();
    await expect(waiting).rejects.toThrow();
    expect(native.publish).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ content: "Waiting" }),
    );
    records.publish.mockClear();
    await service.save(bot, { name: "Echo Two" });
    await vi.waitFor(() => expect(records.publish).toHaveBeenCalledOnce());
    expect(records.publish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ pubkey: bot, name: "Echo Two" }),
      expect.anything(),
    );
    await settle();
    expect(records.publish).toHaveBeenCalledOnce();
    // Removing it there again finishes, and it stays here.
    await service.leave(away);
    expect(service.memberships(bot)).toEqual([
      { key: bot, origin: "https://relay.example.test", connected: true },
    ]);
  });

  it("keeps the agent held while another community's claim is still being answered", async () => {
    const { service, native, run, select, second, connect } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
    // Its runner in the community it joins claims it, unanswered for now.
    let answer = (_: boolean) => {};
    native.claim.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (answer = resolve)),
    );
    native.claim.mockClear();
    select(second.origin);
    await vi.waitFor(() =>
      expect(service.joinable().map((agent) => agent.key)).toEqual([bot]),
    );
    await service.join(bot);
    await vi.waitFor(() => expect(native.claim).toHaveBeenCalledOnce());
    // Its home community goes away meanwhile.
    connect(false);
    await settle();
    expect(native.release).not.toHaveBeenCalled();
    answer(true);
    second.emit({ events: [mention("there")] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.calls[0]?.[0].agent.key).toBe(away);
    await settle();
    expect(native.release).not.toHaveBeenCalled();
  });

  it("retires disconnected memberships before changing global protection", async () => {
    const retire = vi.fn(async (_key: string) => {});
    const { service, native, plugin, second, select } = await joined({
      retire,
      protection: true,
    });
    select("https://relay.example.test");
    second.connect(false);
    await vi.waitFor(() =>
      expect(service.snapshot().running.map((agent) => agent.key)).toEqual([
        bot,
      ]),
    );
    const setProtection = vi.fn(async () => {});
    Object.assign(native, { setProtection });
    await plugin.agentProtection.saveAgent(bot, 0, {});
    expect(retire.mock.calls.map(([key]) => key).sort()).toEqual(
      [bot, away].sort(),
    );
    expect(setProtection).toHaveBeenCalledOnce();
  });

  it("holds a membership joined during a global protection save", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retire = vi.fn(() => held);
    const f = await setup({ retire, protection: true });
    await f.service.create({ type: "example/echo", name: "Echo" });
    const setProtection = vi.fn(async () => {});
    Object.assign(f.native, { setProtection });
    const saving = f.plugin.agentProtection.saveAgent(bot, 0, {});
    await vi.waitFor(() => expect(retire).toHaveBeenCalledWith(bot));
    try {
      f.select(f.second.origin);
      await vi.waitFor(() =>
        expect(f.service.joinable().map((agent) => agent.key)).toEqual([bot]),
      );
      await f.service.join(bot);
      expect(f.plugin.agents.handle(away)).toBeUndefined();
      f.second.emit({ events: [mention("joined-during-save")] });
      await settle();
      expect(f.run).not.toHaveBeenCalled();
      expect(setProtection).not.toHaveBeenCalled();
    } finally {
      release();
      await saving;
    }
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
  });

  it("changes its type only while no community is running a turn", async () => {
    const { service, native, run, ctx, second } = await joined();
    ctx
      .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
      .agents.register<{ prompt: string }>({
        id: "relay",
        title: "Relay",
        defaults: () => ({ config: { prompt: "" } }),
        run: vi.fn(),
      });
    let finish = () => {};
    run.mockImplementationOnce(async ({ workingUntil }) =>
      workingUntil(new Promise<void>((resolve) => (finish = resolve))),
    );
    second.emit({ events: [mention("there")] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    // Its home runner is idle, but its turn here holds the change.
    await expect(service.retype(bot, "other/relay")).rejects.toThrow(
      "Echo is answering; change its type when it finishes",
    );
    expect(native.setType).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() =>
      expect(service.sessionState(away, { channelId: channel })).not.toBe(
        "working",
      ),
    );
    await vi.waitFor(() => service.retype(bot, "other/relay"));
    expect(native.setType).toHaveBeenCalledWith(bot, "other/relay");
    expect(service.find(bot)?.type).toBe("other/relay");
  });

  const restarter = (ctx: Context) =>
    ctx.extend({
      pluginOwner: bundledOwner(
        Object.freeze({ id: "buzz.agents", revision: "bundled" }),
      ),
    }).agents;

  it("restarts an agent by retiring each of its memberships, for bundled plugins only", async () => {
    const retire = vi.fn(async (_key: string) => {});
    const { ctx, plugin } = await joined({ retire });
    await expect(plugin.agents.restartAgent(bot)).rejects.toThrow(
      "available only to bundled plugins",
    );
    expect(retire).not.toHaveBeenCalled();
    await restarter(ctx).restartAgent(bot);
    expect(retire.mock.calls.map(([key]) => key).sort()).toEqual(
      [bot, away].sort(),
    );
  });

  it("refuses to restart an agent while a turn is working or a call is open", async () => {
    const retire = vi.fn(async (_key: string) => {});
    const voice = vi.fn(async (_seat: AgentVoiceSeat<Config>) => ({
      input: vi.fn(),
      close: vi.fn(),
    }));
    const { service, ctx, run, second } = await joined({ retire, voice });
    const agents = restarter(ctx);
    let finish = () => {};
    run.mockImplementationOnce(async ({ workingUntil }) =>
      workingUntil(new Promise<void>((resolve) => (finish = resolve))),
    );
    second.emit({ events: [mention("there")] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await expect(agents.restartAgent(bot)).rejects.toThrow(
      "Echo is answering; restart it when it finishes",
    );
    finish();
    await vi.waitFor(() =>
      expect(service.sessionState(away, { channelId: channel })).not.toBe(
        "working",
      ),
    );
    const agent = service.find(bot);
    const open = service
      .types()
      .find((type) => type.key === "example/echo")?.voice;
    if (!agent || !open) throw new Error("Missing voice fixture");
    const call = new AbortController();
    await open({
      agent,
      conversation: { channelId: channel },
      signal: call.signal,
      output: async () => {},
      ended: () => {},
    });
    await expect(agents.restartAgent(bot)).rejects.toThrow(
      "Echo is in a call; restart it when the call ends",
    );
    expect(retire).not.toHaveBeenCalled();
    call.abort();
    await agents.restartAgent(bot);
    expect(retire).toHaveBeenCalledTimes(2);
  });

  it("refuses a restart while a Huddle seat is opening, and a seat while it restarts", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retire = vi.fn(() => held);
    const { ctx } = await joined({ retire });
    const agents = restarter(ctx);
    // A seat reserved before its bridge opens, as the Huddle owner does.
    const end = agents.reserveVoice(bot);
    await expect(agents.restartAgent(bot)).rejects.toThrow(
      "Echo is in a call; restart it when the call ends",
    );
    expect(retire).not.toHaveBeenCalled();
    end();
    const restarting = agents.restartAgent(bot);
    await vi.waitFor(() => expect(retire).toHaveBeenCalled());
    expect(() => agents.reserveVoice(bot)).toThrow(
      "This agent is restarting or changing provider",
    );
    release();
    await restarting;
    agents.reserveVoice(bot)();
  });

  /** The real Huddle owner seating `agent`, whose bridge opens only when
   * `opened` resolves; reservation and restart are the service's own. */
  function huddleOwner(agents: Agents, agent: Agent, opened: Promise<void>) {
    const owner = "owner";
    const destination = {
      viewer: owner,
      scope: "scope",
      relayUrl: "https://relay.example.test",
      channelId: "parent",
      channelName: "Parent",
    };
    const seated = {
      ...agent,
      owner,
      place: "here" as const,
      relay: destination.relayUrl,
    };
    const quiet = () => () => {};
    const bridge = {
      available: true,
      open: vi.fn(() => opened),
      close: vi.fn(async () => {}),
      touch: vi.fn(async () => {}),
      send: vi.fn(async () => {}),
    };
    const report = vi.fn();
    const relayed = {
      status: "ready",
      scope: "scope",
      viewer: owner,
      session: {
        channels: {
          get: () => ({
            id: "room",
            name: "Room",
            members: [owner, agent.pubkey],
          }),
          subscribeList: quiet,
          resolve: async () => {},
        },
      },
    };
    const relay = {
      snapshot: () => relayed,
      subscribe: quiet,
    } as unknown as RelayData;
    const start = () =>
      createHuddleVoices(
        {
          snapshot: () => ({
            phase: "connected",
            id: "call",
            room: "room",
            muted: false,
            participants: [owner],
            destination,
          }),
          subscribe: quiet,
          voiceListening: () => {},
          voiceThinking: () => {},
        },
        {
          snapshot: () => ({
            status: "ready",
            running: [seated],
          }),
          subscribe: quiet,
          types: () => [
            {
              key: agent.type,
              voice: async () => ({ input() {}, close() {} }),
            },
          ],
          reserveVoice: (key: Agent["key"]) => agents.reserveVoice(key),
        } as unknown as Agents,
        relay,
        bridge,
        report,
      );
    return { bridge, report, start };
  }

  it("refuses a restart while the Huddle owner's bridge is still opening", async () => {
    const retire = vi.fn(async (_key: string) => {});
    const { ctx, service } = await joined({ retire });
    const agents = restarter(ctx);
    const agent = service.find(bot);
    if (!agent) throw new Error("Missing agent");
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const huddle = huddleOwner(agents, agent, opened);
    const stop = huddle.start();
    try {
      await vi.waitFor(() => expect(huddle.bridge.open).toHaveBeenCalled());
      // The bridge is still opening: the seat holds.
      await expect(agents.restartAgent(bot)).rejects.toThrow(
        "Echo is in a call; restart it when the call ends",
      );
      expect(retire).not.toHaveBeenCalled();
      open();
      await settle();
      await expect(agents.restartAgent(bot)).rejects.toThrow("in a call");
      expect(retire).not.toHaveBeenCalled();
      // The seat ends with the call; the restart goes ahead.
      await stop();
      await agents.restartAgent(bot);
      expect(retire).toHaveBeenCalled();
    } finally {
      open();
      await stop();
    }
  });

  it("admits no turn while an agent restarts", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retire = vi.fn(() => held);
    const { ctx, run, second } = await joined({ retire });
    const restarting = restarter(ctx).restartAgent(bot);
    await vi.waitFor(() => expect(retire).toHaveBeenCalled());
    second.emit({ events: [mention("during-restart")] });
    await settle();
    expect(run).not.toHaveBeenCalled();
    release();
    await restarting;
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  });
});

it("keeps an agent running while its community reconnects, and stops it on disconnect or leave", async () => {
  const { service, connect, reconnecting, leave } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const running = () => service.snapshot().running.map((agent) => agent.pubkey);
  reconnecting();
  expect(service.find(bot)).toBeUndefined();
  expect(running()).toEqual([bot]);
  connect(false);
  expect(running()).toEqual([]);
  connect(true);
  expect(running()).toEqual([bot]);
  leave("https://relay.example.test");
  expect(running()).toEqual([]);
  expect(service.relay(bot)).toBeUndefined();
});

it("tries a failed unselected community again every so often, and leaves the selected one's Retry to the viewer", async () => {
  vi.useFakeTimers();
  const { service, relay, fail, second, select } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  fail();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(relay.retry).not.toHaveBeenCalled();
  select(second.origin);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(relay.retry).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(relay.retry).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(relay.retry).toHaveBeenCalledTimes(2);
});

it("is not woken by reactions, deletions or encrypted DMs", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const ownMessage = "p1".padEnd(64, "0");
  emit({
    events: [
      event("react", {
        pubkey: viewer,
        kind: 7,
        tags: [
          ["e", ownMessage],
          ["p", bot],
        ],
      }),
      event("delete", { kind: 5, tags: [["e", ownMessage]] }),
      event("dm", { pubkey: viewer, kind: 4, tags: [["p", bot]] }),
    ],
  });
  emit({ events: [event("m", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({ type: "mention" });
});

it("wakes on an unmentioned message only in a one-to-one DM it is in", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const inDm = (id: string, patch: Partial<RelayEvent> = {}) =>
    event(id, {
      pubkey: viewer,
      ...patch,
      tags: [["h", dm], ...(patch.tags ?? [])],
    });
  const auth = ["auth", viewer, "", "f".repeat(128)];
  emit({
    events: [
      // Not conversation with it: a stream message, an unmentioned group DM,
      // DMs it is not known to be in, an edit, a reaction and its own message.
      event("stream"),
      event("group", { tags: [["h", groupDm]] }),
      event("others", { tags: [["h", "dm-others"]] }),
      event("unknown", { tags: [["h", "dm-unknown"]] }),
      inDm("edit", { kind: 40003 }),
      inDm("like", { kind: 7, tags: [["e", "x".repeat(64)]] }),
      inDm("own", { pubkey: bot }),
    ],
  });
  await settle();
  expect(run).not.toHaveBeenCalled();
  // Naming someone else in a one-to-one DM still talks to the agent; a group
  // DM wakes it only through the mention.
  emit({ events: [inDm("hello")] });
  emit({
    events: [inDm("more", { tags: [["e", "x".repeat(64), "", "reply"]] })],
  });
  emit({ events: [inDm("about", { tags: [["p", other]] })] });
  emit({
    events: [
      event("asked", {
        pubkey: viewer,
        tags: [
          ["h", groupDm],
          ["p", bot],
        ],
      }),
    ],
  });
  // The runner keys on the channel, not the author: someone outside the roster
  // is queued too, and the runtime's `fromOwner` is what turns them away.
  // Another of the owner's agents is heard like anyone else.
  emit({ events: [inDm("stranger", { pubkey: other })] });
  emit({ events: [inDm("sibling", { pubkey: sibling, tags: [auth] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(6));
  expect(run.mock.calls.map(([{ trigger }]) => trigger)).toMatchObject([
    { type: "mention", event: { id: "hello".padEnd(64, "0") } },
    { type: "mention", event: { id: "more".padEnd(64, "0") } },
    { type: "mention", event: { id: "about".padEnd(64, "0") } },
    { type: "mention", event: { id: "asked".padEnd(64, "0") } },
    { type: "mention", event: { id: "stranger".padEnd(64, "0") } },
    { type: "mention", event: { id: "sibling".padEnd(64, "0") } },
  ]);
});

it("hears another of the owner's agents like anyone else", async () => {
  const { service, run, emit, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.create({ type: "example/echo", name: "Sibling" });
  run.mockImplementation(async ({ agent, trigger }) => {
    if (trigger.type === "timer") return;
    await agent.publish({ kind: 9, content: "hi" });
  });
  emit({
    events: [
      event("start", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const echoMessage = (await published(native, 9))[0]?.id;
  const auth = ["auth", viewer, "", "f".repeat(128)];
  // The sibling replies to Echo's message without naming it, and says "deploy",
  // which Echo's watch matches: the watch wakes Echo.
  emit({
    events: [
      event("reply", {
        pubkey: sibling,
        content: "deploy",
        tags: [["h", channel], ["e", echoMessage], DEPLOY, auth],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1]?.[0].trigger).toMatchObject({
    type: "watch",
    event: { pubkey: sibling },
  });
  // Naming Echo wakes it, even in reply to Echo's own message.
  emit({
    events: [
      event("callback", {
        pubkey: sibling,
        tags: [["h", channel], ["e", echoMessage], ["p", bot], auth],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  expect(run.mock.calls[2]?.[0].trigger).toMatchObject({
    type: "mention",
    event: { pubkey: sibling },
  });
});

it("hears a reaction to its own message through a watch", async () => {
  const { service, run, emit, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/likes": {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [7],
      },
    },
  });
  run.mockImplementation(async ({ agent, trigger }) => {
    if (trigger.type === "mention")
      await agent.publish({ kind: 9, content: "hi" });
  });
  emit({
    events: [
      event("start", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const echoMessage = (await published(native, 9))[0]?.id;
  emit({
    events: [
      event("like", {
        pubkey: viewer,
        kind: 7,
        content: "+",
        tags: [
          ["h", channel],
          ["e", echoMessage],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1]?.[0].trigger).toMatchObject({
    type: "watch",
    slug: "watch/likes",
    event: { id: "like".padEnd(64, "0") },
  });
});

it("answers the owner and agents the owner attested, nobody else", async () => {
  const secret = schnorr.utils.randomSecretKey();
  const owner = bytesToHex(schnorr.getPublicKey(secret));
  const agent = bytesToHex(
    schnorr.getPublicKey(schnorr.utils.randomSecretKey()),
  );
  const digest = createHash("sha256")
    .update(`nostr:agent-auth:${agent}:`)
    .digest();
  const auth = ["auth", owner, "", bytesToHex(schnorr.sign(digest, secret))];
  const from = (pubkey: string, tags: string[][] = []) =>
    event("gate", { pubkey, tags });
  expect(await fromOwner(from(owner), owner)).toBe(true);
  expect(await fromOwner(from(agent, [auth]), owner)).toBe(true);
  expect(await fromOwner(from(agent), owner)).toBe(false);
  // Another key cannot borrow the agent's attestation, nor claim an owner.
  expect(await fromOwner(from(other, [auth]), owner)).toBe(false);
  expect(
    await fromOwner(from(agent, [["auth", owner, "", "0".repeat(128)]]), owner),
  ).toBe(false);
});

it("accepts relay workflow delegation only from this agent's owner", async () => {
  const relay = keypair();
  const workflow = { authority: relay.pubkey, agent: bot };
  const prompt = eventDto(
    signed(relay, {
      kind: 9,
      content: "@bot work",
      tags: [
        ["buzz:workflow", "true"],
        ["buzz:workflow-owner", viewer],
        ["buzz:workflow-mention", bot],
      ],
    }),
  );
  expect(await fromOwner(prompt, viewer, workflow)).toBe(true);
  expect(await fromOwner(prompt, other, workflow)).toBe(false);
  expect(await fromOwner(prompt, viewer)).toBe(false);
});
