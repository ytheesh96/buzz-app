// AgentsService methods: attention. A layer of the class in service.ts.
import { PLACEMENT_NOTE_LIMIT } from "./mention-placement";
import { appClient, readFile } from "../../buzz-mcp/app-client";
import { respond } from "../../buzz-mcp/rpc";
import { connectMcp } from "../../buzz-mcp/connection";
import type {
  HostMcpServer,
  HostProcess,
  HostProcessOptions,
} from "../host/service";
import { spawnAgentCommand } from "./command";
import { bundledAttention } from "./attention-command";
import { CHAT_KINDS, interestPaused, sourceCompleted } from "./attention";
import { ownerReads } from "./reads";
import { createToolOperation, type AgentToolProvider } from "./tool-operation";
import { bytesToHex } from "nostr-tools/utils";
import type { Contribution } from "../../plugins/contributions";
import { eventDto, hasEventProof, type RelayEvent } from "../relay/events";
import type { AttentionObject } from "./attention";
import { pubkeyOf, type AgentKey } from "./membership";
import { recentEntries, type AttentionEntry } from "./store";
import { soloChat } from "./solo-chat";
import { AttentionSources, type AttentionProducer } from "./attention-sources";
import { type AddedTool, BUZZ_SESSION } from "../../buzz-mcp/session-tools";
import type {
  Agent,
  AgentInstructions,
  Agents,
  AgentWake,
  HandoffSource,
  Trigger,
  TurnInstructions,
} from "./types";
import {
  runnersOf,
  serializable,
  INSTRUCTIONS_TEXT_LIMIT,
} from "./service-helpers";
import { AgentsServiceRegistry } from "./service-registry";

export abstract class AgentsServiceAttention extends AgentsServiceRegistry {
  addTool(tool: AddedTool) {
    if (
      !/^[a-z][a-z0-9_]{0,63}$/.test(tool.name ?? "") ||
      BUZZ_SESSION.tools.some((core) => core.name === tool.name) ||
      // Reserved so a retired owner_ tool name can never reach plugin code.
      tool.name.startsWith("owner_") ||
      !tool.description ||
      tool.inputSchema?.type !== "object" ||
      !serializable(tool.inputSchema) ||
      typeof tool.call !== "function"
    )
      throw new Error(
        "Agent tools need a lowercase name no Buzz tool has, a description, a JSON object inputSchema and call",
      );
    // Reserved from registration, not activation: plugins starting together
    // are not active yet, and the second to take a name must fail.
    if (this.toolNames.has(tool.name))
      throw new Error(`Another plugin adds agent tool ${tool.name}`);
    this.addedTools.register(this.ctx, { ...tool, id: tool.name });
    this.ctx.effect(() => {
      this.toolNames.add(tool.name);
      return () => this.toolNames.delete(tool.name);
    });
  }
  createToolOperation(id: string): AgentToolProvider {
    const ctx = this.ctx;
    const owner = ctx.pluginOwner;
    if (!owner || !/^[a-z][a-z0-9_-]{0,63}$/.test(id))
      throw new Error("An installed plugin must name its agent operation");
    const name = `${owner.id}/${id}`;
    if (this.operationNames.has(name))
      throw new Error(`Agent operation already registered: ${name}`);
    let active = false;
    ctx.effect(() => {
      this.operationNames.add(name);
      active = true;
      return () => {
        active = false;
        this.operationNames.delete(name);
      };
    });
    return createToolOperation(name, (client, context, tool) => {
      const agent = this.ready(client.key);
      const binding = agent && this.bindingOf(agent);
      if (!agent || !binding)
        throw new Error("The agent operation needs a live community");
      const epoch = binding.connection.epoch;
      const viewer = { ...agent, pubkey: binding.viewer };
      let invalid = false;
      const check = () => {
        if (
          invalid ||
          !active ||
          !ctx.pluginStatus.isActive(owner.id, owner.revision) ||
          !this.addedTools
            .snapshot()
            .includes(tool as Contribution<AddedTool & { id: string }>) ||
          binding.controller.signal.aborted ||
          this.bindingOf(agent) !== binding ||
          binding.connection.epoch !== epoch ||
          binding.connection.since === undefined ||
          this.communities.snapshot().viewer !== binding.viewer ||
          this.ready(client.key)?.pubkey !== agent.pubkey ||
          client.pubkey !== agent.pubkey ||
          client.owner !== binding.viewer ||
          !context.channel ||
          this.reads(agent, { tags: [["h", context.channel]] }) !== true ||
          this.reads(viewer, { tags: [["h", context.channel]] }) !== true
        )
          throw new Error("The agent operation binding is no longer active");
      };
      check();
      const release = binding.session.channels.subscribeList(() => {
        try {
          check();
        } catch {
          invalid = true;
        }
      });
      return {
        viewer: binding.viewer,
        community: binding.origin,
        check,
        release,
      };
    });
  }
  addInstructions(instructions: AgentInstructions) {
    // What is checked is what is kept, whatever the object does later.
    const { id, text, when } = instructions;
    if (
      !/^[a-z0-9][a-z0-9._-]*$/.test(id ?? "") ||
      typeof text !== "string" ||
      !text.trim() ||
      (when !== undefined && typeof when !== "function")
    )
      throw new Error("Agent instructions need an id and text");
    if (new TextEncoder().encode(text.trim()).length > INSTRUCTIONS_TEXT_LIMIT)
      throw new Error(
        `Agent instructions are over ${INSTRUCTIONS_TEXT_LIMIT} bytes`,
      );
    this.addedInstructions.register(
      this.ctx,
      when ? { id, text, when } : { id, text },
    );
  }
  /** The instructions active plugins give this agent's turns now, ordered by
   * plugin and id so the order plugins start in does not change a prompt. */
  protected turnInstructions(agent: Agent): readonly TurnInstructions[] {
    const current = this.agent(agent.key) ?? agent;
    return this.addedInstructions
      .snapshot()
      .filter((entry) => {
        try {
          // Only true admits them: an async `when` gives a Promise.
          return !entry.when || entry.when(current) === true;
        } catch (error) {
          console.warn("Agent instructions failed to match", entry.key, error);
          return false;
        }
      })
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((entry) => ({ plugin: entry.pluginId, text: entry.text }));
  }
  addAttentionSource(source: import("./attention-sources").AttentionSource) {
    const plugin = this.ctx.pluginOwner?.id;
    if (
      bundledAttention.providers.some(
        ({ provider }) => provider === `${plugin}/${source.id}`,
      )
    )
      throw new Error(
        "Attention command sources are built into Buzz. Update the Attention UI plugin.",
      );
    if (
      !plugin ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(source.id) ||
      typeof source.run !== "function" ||
      (source.present !== undefined && typeof source.present !== "function") ||
      (source.description !== undefined &&
        (typeof source.description !== "string" ||
          !source.description.trim())) ||
      (source.configExample !== undefined &&
        (!source.configExample ||
          typeof source.configExample !== "object" ||
          Array.isArray(source.configExample) ||
          !serializable(source.configExample)))
    )
      throw new Error(
        "A plugin source needs an id, run and valid discovery metadata",
      );
    const connect = async (
      key: AgentKey,
      options: Readonly<{
        signal: AbortSignal;
        channel?: string | undefined;
        root?: string | undefined;
        cwd?: string;
      }>,
    ): Promise<HostMcpServer> => {
      if (!this.ctx.pluginOwner)
        throw new Error("Only an installed plugin connects as an agent");
      options.signal.throwIfAborted();
      const handle = runnersOf(this).handle(key);
      if (!handle) throw new Error("This agent is not running here");
      const host = this.ctx.host;
      if (!host?.serveMcp)
        throw new Error("Agent connections require a desktop MCP host");
      const reads = () => {
        const source = ownerReads(this.relay(key), pubkeyOf(key));
        if (!source) throw new Error("The agent's community is not connected");
        return source;
      };
      const source = reads();
      const topLevel =
        options.channel !== undefined &&
        (await soloChat(
          () => this.relay(key),
          handle.owner,
          options.channel,
          options.signal,
        ));
      return connectMcp(
        host.serveMcp.bind(host),
        (signal) => {
          const client = appClient(handle, {
            signal,
            relayAuthor: source.relayAuthor?.(),
            signingAuthority: source.workflowAuthority() ?? null,
            searchFrom: source.searchFrom?.(),
            check: () => {
              handle.attention.enabled();
              if (reads().connection !== source.connection)
                throw new Error("The agent's community connection changed");
            },
            read: async (path) => {
              if (handle.protection) {
                if (!host.spawn)
                  throw new Error("Protected file reading is unavailable");
                return readFile(
                  host.spawn.bind(host),
                  options.cwd ?? "~",
                  path,
                  signal,
                  handle.protection.processProtection,
                );
              }
              if (!host.readFile)
                throw new Error("This plugin cannot read local files");
              return host.readFile(
                path,
                options.cwd === undefined ? undefined : { cwd: options.cwd },
              );
            },
            memories: (slug, strong) =>
              reads().memoryListing(signal, slug, strong),
          });
          return (message) =>
            respond(
              client,
              {
                ...(options.channel === undefined
                  ? {}
                  : { channel: options.channel }),
                ...(topLevel
                  ? { topLevel: true }
                  : options.root === undefined
                    ? {}
                    : { root: options.root }),
              },
              message,
            );
        },
        options.signal,
      );
    };
    const spawn = async (
      key: AgentKey,
      watch: string,
      process: string,
      options: Omit<HostProcessOptions, "mcp"> & {
        signal: AbortSignal;
        channel?: string | undefined;
        root?: string | undefined;
      },
    ): Promise<HostProcess> => {
      options.signal.throwIfAborted();
      const host = this.ctx.host;
      if (!host?.spawn)
        throw new Error("Agent commands require a desktop process host");
      const handle = runnersOf(this).handle(key);
      if (!handle) throw new Error("This agent is not running here");
      if (handle.protection)
        throw new Error(
          "Protected agents cannot run external Attention commands until that execution path supports complete protection",
        );
      const connectionSource = ownerReads(this.relay(key), pubkeyOf(key));
      if (!connectionSource)
        throw new Error("The agent's community is not connected");
      const current = runnersOf(this).attentionCommandCurrent(key);
      const spawn = host.spawn.bind(host);
      return spawnAgentCommand(
        {
          connect: (signal) => connect(key, { ...options, signal }),
          spawn: (settings) =>
            spawn(process, {
              ...settings,
              env: {
                ...settings.env,
                BUZZ_ATTENTION_COMMAND: JSON.stringify([
                  key,
                  plugin,
                  source.id,
                  watch,
                  process,
                ]),
              },
            }),
          subscribe: (changed) => {
            const agent = this.subscribe(changed);
            const community = this.relay(key)?.subscribe(changed);
            return () => {
              agent();
              community?.();
            };
          },
          check: () => {
            if (!current())
              throw new Error(
                "This agent can no longer run the Attention command",
              );
            if (
              ownerReads(this.relay(key), pubkeyOf(key))?.connection !==
              connectionSource.connection
            )
              throw new Error("The agent's community connection changed");
          },
        },
        options,
      );
    };
    this.attentionSources.register(this.ctx, {
      ...source,
      run: async (input) => {
        const {
          agent,
          watch: { channel, root },
        } = input;
        const completed = new AbortController();
        const signal = AbortSignal.any([input.signal, completed.signal]);
        try {
          await source.run({
            ...input,
            spawn: (process, options) =>
              spawn(agent, input.id, process, {
                ...options,
                signal,
                channel,
                root,
              }),
          });
        } finally {
          completed.abort();
        }
      },
      ...(source.configExample === undefined
        ? {}
        : { configExample: JSON.parse(JSON.stringify(source.configExample)) }),
    });
  }
  protected attentionProvider(source: Contribution<AttentionProducer>) {
    return (
      bundledAttention.providers.find(
        ({ plugin, id }) => source.pluginId === plugin && source.id === id,
      )?.provider ?? source.key
    );
  }
  protected history(
    key: AgentKey,
    object: AttentionObject,
    events: readonly AttentionEntry[] = [],
    lastWokeAt?: number,
  ) {
    void this.queued(key, async () => {
      const record = this.records[key];
      if (!record || record.attention[object.slug] !== object) return;
      const { output, ...prior } = record.attentionHistory?.[object.slug] ?? {};
      const kept = recentEntries([...(prior.events ?? []), ...events]);
      // Entries replace the one string a watch kept before them.
      const entry = {
        ...prior,
        ...(lastWokeAt !== undefined ? { lastWokeAt } : {}),
        ...(kept.length
          ? { events: kept }
          : output !== undefined
            ? { output }
            : {}),
      };
      await this.commit(key, record, {
        ...record,
        attentionHistory: { ...record.attentionHistory, [object.slug]: entry },
      });
      this.update();
    }).catch((error) => console.warn("Attention history was not saved", error));
  }
  protected startAttentionSource(source: Contribution<AttentionProducer>) {
    const sources = new AttentionSources(
      {
        completed: (key, object) =>
          sourceCompleted(this.records[key]?.sourceRuns, object),
        finish: (key, object, revision) =>
          runnersOf(this).completeSource(key, object, revision),
        revision: (key, slug) => this.attentionRevision(key, slug),
        emit: (key, object, text, current, revision) => {
          const agent = this.state.running.find((agent) => agent.key === key);
          if (
            !agent?.attentionEnabled ||
            agent.attention[object.slug] !== object ||
            !object.value.enabled ||
            interestPaused(agent.attention, object.value.interest_id)
          )
            throw new Error("This source watch is no longer enabled");
          // Output keeps its end, where a failure is summarised.
          this.history(key, object, [
            { at: Math.floor(Date.now() / 1000), text: text.slice(-2000) },
          ]);
          runnersOf(this).wakeSource(
            key,
            {
              type: "source",
              slug: object.slug,
              watch: object.value,
              plugin: source.pluginId,
              text,
            },
            object,
            current,
            revision,
          );
        },
      },
      this.sourceTails,
    );
    const update = () =>
      sources.reconcile(
        this.attentionProvider(source),
        source,
        this.state.running.filter(({ key }) => runnersOf(this).runs(key)),
        (key) => runnersOf(this).transitioning(key),
      );
    const unsubscribe = this.subscribe(update);
    update();
    return () => {
      unsubscribe();
      sources.stop();
    };
  }
  canDeliverMention(key: AgentKey): boolean {
    return !!this.ready(key) && runnersOf(this).runs(key);
  }
  async deliverMention(
    key: AgentKey,
    event: RelayEvent,
    options: Readonly<{ note?: string }> = {},
  ): Promise<import("./runner").MentionDelivery> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !this.ctx.pluginStatus.isActive(owner.id, owner.revision))
      throw new Error("Only an enabled plugin delivers a mention");
    let signed: RelayEvent;
    try {
      signed = hasEventProof(event) ? event : eventDto(event);
    } catch {
      return { status: "dropped", reason: "not-owner" };
    }
    const agent = this.ready(key);
    if (!agent) return { status: "dropped", reason: "unavailable" };
    const channel = signed.tags.find(([name]) => name === "h")?.[1];
    if (
      signed.pubkey !== agent.owner ||
      !CHAT_KINDS.includes(signed.kind) ||
      !channel
    )
      return { status: "dropped", reason: "not-owner" };
    if (this.member(agent, signed) !== true)
      return { status: "dropped", reason: "unavailable" };
    const note =
      typeof options.note === "string" && options.note.trim()
        ? options.note.trim().slice(0, PLACEMENT_NOTE_LIMIT)
        : undefined;
    return runnersOf(this).deliverMention(key, signed, channel, note);
  }
  wake(key: AgentKey, wake: AgentWake): void;
  wake(
    key: AgentKey,
    wake: AgentWake,
    options: Parameters<Agents["wake"]>[2],
  ): ReturnType<Agents["wake"]>;
  wake(
    key: AgentKey,
    wake: AgentWake,
    options?: Parameters<Agents["wake"]>[2],
  ) {
    const owner = this.ctx.pluginOwner;
    if (!owner) throw new Error("Only a plugin wakes an agent");
    const trigger = this.pluginWake(wake, { plugin: owner.id });
    if (options === undefined) return runnersOf(this).wakeIn(key, trigger);
    if (typeof options?.current !== "function")
      throw new Error("A guarded wake needs a current predicate");
    // Validate before returning a Promise, as with the wake arguments.
    if (options.signal !== undefined) AbortSignal.any([options.signal]);
    return this.guardedWake(key, trigger, options);
  }
  private async guardedWake(
    key: AgentKey,
    trigger: Extract<Trigger, { type: "plugin" }>,
    options: Parameters<Agents["wake"]>[2],
  ): ReturnType<Agents["wake"]> {
    const ctx = this.ctx;
    const owner = ctx.pluginOwner;
    if (!owner) throw new Error("Only a plugin wakes an agent");
    const { signal, current: isCurrent } = options;
    const agent = this.ready(key);
    const binding = agent && this.bindingOf(agent);
    if (!agent || !binding) return { status: "dropped", reason: "unavailable" };
    const epoch = binding.connection.epoch;
    const lifetime = new AbortController();
    let pending = true;
    const release = ctx.effect(() => () => {
      if (pending) lifetime.abort();
    });
    const available = () => {
      const current = this.ready(key);
      const address = { tags: [["h", trigger.channel]] };
      return (
        !lifetime.signal.aborted &&
        ctx.pluginStatus.isActive(owner.id, owner.revision) &&
        !binding.controller.signal.aborted &&
        this.bindingOf(agent) === binding &&
        binding.connection.epoch === epoch &&
        binding.connection.since !== undefined &&
        this.communities.snapshot().viewer === binding.viewer &&
        current?.pubkey === agent.pubkey &&
        current.owner === agent.owner &&
        current.type === agent.type &&
        this.member(current, address) === true &&
        this.reads({ ...current, pubkey: binding.viewer }, address) === true
      );
    };
    try {
      return await runnersOf(this).wakeGuarded(
        key,
        trigger,
        { ...(signal ? { signal } : {}), current: isCurrent },
        available,
        AbortSignal.any([lifetime.signal, binding.controller.signal]),
      );
    } finally {
      pending = false;
      release();
    }
  }
  protected wakeIn(
    key: AgentKey,
    wake: AgentWake,
    source: Readonly<{ plugin: string } | { from: HandoffSource }>,
  ) {
    runnersOf(this).wakeIn(key, this.pluginWake(wake, source));
  }
  private pluginWake(
    { channel, root, topLevel, text }: AgentWake,
    source: Readonly<{ plugin: string } | { from: HandoffSource }>,
  ): Extract<Trigger, { type: "plugin" }> {
    if (!channel || !text.trim())
      throw new Error("A wake needs a channel and text");
    // Harnesses find the thread from a well-formed id; any other would leave
    // them answering at the wake's own id.
    if (root !== undefined && !/^[0-9a-f]{64}$/i.test(root))
      throw new Error("A wake's root must be the thread's 64-hex event id");
    if (topLevel !== undefined && (topLevel !== true || root !== undefined))
      throw new Error("A wake is in a thread or at the top level, not both");
    return {
      type: "plugin",
      ...source,
      channel,
      ...(root ? { root: root.toLowerCase() } : {}),
      ...(topLevel ? { topLevel } : {}),
      text,
      id: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
      at: Date.now(),
    };
  }
}
