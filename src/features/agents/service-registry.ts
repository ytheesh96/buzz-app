// AgentsService methods: registry. A layer of the class in service.ts.
import { MODEL_FIELDS, resolveModelRoute, routable } from "./model-routing";
import type { AgentSessionRouter } from "./session-admission";
import type { MentionPlacer } from "./mention-placement";
import type { MentionContextSource } from "./mention-context";
import type {
  AgentExecutionProvider,
  AgentExecutionSession,
} from "./execution";
import type { JsonValue } from "../navigation/targets";
import { isBundledOwner } from "../../plugins/provenance";
import {
  offRecommended,
  onRecommended,
  SOURCE_MS,
  withRecommended,
} from "./recommended";
import {
  checkNote,
  noteId,
  noteOf,
  type PluginNote,
  withNote,
} from "./plugin-notes";
import { TIMEOUT_LIMIT_MS } from "./runner";
import {
  dispatchAgentHooks,
  type AgentHook,
  type AgentHookContext,
  type AgentHookDispatchOptions,
} from "./hooks";
import type { Context } from "@deepseek-ai/cordis";
import { type ModelRouter, type TurnPick, withRoutes } from "./model-routes";
import type { AgentKey } from "./membership";
import { HARNESS } from "./gateway/route";
import type {
  Agent,
  AgentAddedTab,
  AgentCardAction,
  AgentCardStatus,
  AgentAvatarSource,
  AgentType,
  AgentVoicePipe,
  GatewayHarnessSource,
  HostedAgentType,
  Models,
  ModelSettings,
  NoteChange,
  RecommendedSource,
  RegisteredAgentType,
  SessionPlace,
  Trigger,
} from "./types";
import { freezeArray } from "../../shared/freeze-array.ts";
import { clearMcpFailures } from "./mcp-servers";
import { runnersOf } from "./service-helpers";
import { AgentsServiceRetype } from "./service-retype";

export abstract class AgentsServiceRegistry extends AgentsServiceRetype {
  registerSessionRouter(router: AgentSessionRouter) {
    this.sessionAdmissions.register(this.ctx, router);
  }
  registerMentionPlacement(placer: MentionPlacer) {
    this.mentionPlacements.register(this.ctx, placer);
  }
  registerMentionContext(source: MentionContextSource) {
    if (
      typeof source?.id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(source.id) ||
      typeof source.note !== "function"
    )
      throw new Error("A mention context source needs an id and note callback");
    this.mentionContexts.register(this.ctx, source);
  }
  protected async checkExecution(key: AgentKey, type: string) {
    if (!(await this.executions.inspect(key))) return;
    if (!this.types().find((kind) => kind.key === type)?.execution)
      throw new Error(
        "This runtime does not support the saved execution binding",
      );
    await this.executions.check(key, type);
  }
  protected async checkExecutionType(pubkey: string, type: string) {
    for (const member of this.identities)
      if (member.pubkey === pubkey && !member.deleted)
        await this.checkExecution(member.key, type);
  }

  registerExecution(provider: AgentExecutionProvider) {
    this.executions.register(this.ctx, provider);
  }
  async bindExecution(
    key: AgentKey,
    binding: Readonly<{ id: string; config?: JsonValue }>,
  ) {
    const member = this.liveMember(key);
    if (
      !member ||
      !this.types().find((type) => type.key === member.type)?.execution
    )
      throw new Error("This agent does not support plugin execution");
    if (member.protection)
      throw new Error("Plugin execution does not support protected agents");
    if (!this.types().find((type) => type.key === member.type)?.retire)
      throw new Error(
        "This runtime cannot safely change its execution provider",
      );
    await runnersOf(this).retype(key, member.name, () =>
      this.typeChange(member, async () => {
        await this.executions.bind(this.ctx, key, member.type, binding);
      }),
    );
  }
  executionBinding(key: AgentKey) {
    if (!this.liveMember(key)) throw new Error("No such agent on this device");
    return this.executions.read(key);
  }
  async startsProtected() {
    return (await this.protection.snapshot()).defaults !== null;
  }
  async inspectExecution(key: AgentKey) {
    if (!this.liveMember(key)) throw new Error("No such agent on this device");
    return this.executions.inspect(key);
  }
  async execution(key: AgentKey, session: AgentExecutionSession) {
    const member = this.liveMember(key);
    if (!member) throw new Error("No such agent on this device");
    if (member.protection && (await this.executions.inspect(key)))
      throw new Error("Plugin execution does not support protected agents");
    return this.executions.open(this.ctx, key, member.type, session);
  }
  registerHook(hook: AgentHook) {
    const adapter = this.contributions
      .snapshot()
      .find((type) => type.key === hook.harness);
    if (adapter && !adapter.hooks?.events.includes(hook.event))
      throw new Error(
        `Hook event ${hook.event} is not supported by ${hook.harness}`,
      );
    this.hookContributions.register(this.ctx, hook);
  }
  dispatchHook(
    harness: string,
    event: string,
    input: unknown,
    context: AgentHookContext,
    options: AgentHookDispatchOptions,
  ) {
    const owner = this.ctx.pluginOwner;
    if (!owner || !harness.startsWith(`${owner.id}/`))
      throw new Error(
        "Plugins can dispatch hooks only for their own agent types",
      );
    return dispatchAgentHooks(
      this.hookContributions.handlers(harness, event),
      input,
      context,
      options.accepts,
      options.milliseconds,
      options.compose,
    );
  }

  register<Config>(type: AgentType<Config>) {
    if (
      !/^[a-z0-9][a-z0-9._-]*$/.test(type.id ?? "") ||
      !type.title ||
      typeof type.defaults !== "function"
    )
      throw new Error("Agent types need an id, a title and defaults");
    if (
      type.timeoutMs !== undefined &&
      !(
        Number.isInteger(type.timeoutMs) &&
        type.timeoutMs >= 1 &&
        type.timeoutMs <= TIMEOUT_LIMIT_MS
      )
    )
      throw new Error(
        `Agent type timeoutMs must be a whole number from 1 to ${TIMEOUT_LIMIT_MS}`,
      );
    const folders = type.skillFolders;
    if (
      folders !== undefined &&
      !(
        Array.isArray(folders) &&
        folders.length <= 8 &&
        Array.from(folders).every((folder) => typeof folder === "string")
      )
    )
      throw new Error("Agent type skillFolders must be up to 8 folders");
    const skillFolders = folders
      ? freezeArray(folders.map((folder) => folder.trim()).filter(Boolean))
      : undefined;
    const { remote } = type;
    if (
      remote &&
      (type.run ||
        type.timeoutMs !== undefined ||
        (["provision", "activate", "profile", "remove"] as const).some(
          (step) => typeof remote[step] !== "function",
        ))
    )
      throw new Error(
        "A hosted agent type has provision, activate, profile and remove, and no run or timeoutMs",
      );
    const voice = (type as unknown as AgentType).voice;
    const models = type.models;
    const pluginId = this.ctx.pluginOwner?.id;
    const own =
      models &&
      (async (agent: Agent<Config>, place?: SessionPlace, runtime?: string) => {
        await this.checkExecution(agent.key, agent.type);
        const kind = this.types().find((item) => item.key === agent.type);
        const resolvedPlace =
          place && kind ? this.sessionPlace(agent, kind, place) : place;
        return runtime !== undefined
          ? models(agent, resolvedPlace, runtime)
          : models(agent, resolvedPlace);
      });
    if (own && pluginId) {
      const key = `${pluginId}/${type.id}`;
      this.ownModels.set(key, own as (agent: Agent) => Promise<Models>);
      this.ctx.effect(() => () => {
        if (this.ownModels.get(key) === (own as unknown))
          this.ownModels.delete(key);
      });
    }
    this.contributions.register(this.ctx, {
      ...type,
      ...(skillFolders && { skillFolders }),
      ...(own && {
        models: async (
          agent: Agent<Config>,
          place?: SessionPlace,
          runtime?: string,
        ) => {
          const listed = await own(agent, place, runtime);
          // Only where a turn can run on one: see `modelRoute`.
          return routable(agent) ? withRoutes(type.id, listed) : listed;
        },
      }),
      ...(voice
        ? {
            voice: (seat: AgentVoicePipe) =>
              runnersOf(this).openVoice(seat, voice, pluginId),
          }
        : {}),
    } as unknown as HostedAgentType);
  }
  registerTab(tab: AgentAddedTab) {
    if (
      !/^[a-z0-9][a-z0-9._-]*$/.test(tab.id ?? "") ||
      !tab.title ||
      typeof tab.component !== "function" ||
      (tab.when !== undefined && typeof tab.when !== "function") ||
      (tab.subscribe !== undefined && typeof tab.subscribe !== "function")
    )
      throw new Error("Agent tabs need an id, a title and a component");
    this.tabContributions.register(this.ctx, tab);
    // A new state object, so views asking `when` render again.
    const { subscribe } = tab;
    if (subscribe) this.ctx.effect(() => subscribe(() => this.renderAgain()));
  }
  registerAction(action: AgentCardAction) {
    if (
      !action ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(action.id ?? "") ||
      typeof action.label !== "string" ||
      !action.label.trim() ||
      typeof action.run !== "function" ||
      (action.icon !== undefined && typeof action.icon !== "function") ||
      (action.appliesTo !== undefined &&
        typeof action.appliesTo !== "function") ||
      (action.subscribe !== undefined && typeof action.subscribe !== "function")
    )
      throw new Error("Agent card actions need an id, a label and a run");
    this.actionContributions.register(this.ctx, action);
    // A new state object, so cards asking `appliesTo` render again.
    const { subscribe } = action;
    if (subscribe) this.ctx.effect(() => subscribe(() => this.renderAgain()));
  }
  registerCardStatus(status: AgentCardStatus) {
    if (
      !status ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(status.id ?? "") ||
      typeof status.component !== "function"
    )
      throw new Error("Agent card statuses need an id and a component");
    this.cardStatusContributions.register(this.ctx, status);
  }
  /** A new state object, so views reading contributions render again. */
  protected renderAgain() {
    this.state = Object.freeze({ ...this.state });
    this.notify();
  }
  registerAvatarSource(source: AgentAvatarSource) {
    const component: unknown = source?.component;
    if (
      typeof source?.id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(source.id) ||
      typeof source.title !== "string" ||
      !source.title.trim() ||
      source.title.length > 64 ||
      typeof source.image !== "function" ||
      // Any ComponentType: a function, or React.memo/forwardRef/lazy.
      !(
        typeof component === "function" ||
        (typeof component === "object" &&
          component !== null &&
          "$$typeof" in component)
      )
    )
      throw new Error(
        "Avatar sources need an id, a title of up to 64 characters, an image function and a component",
      );
    this.avatarSourceContributions.register(this.ctx, source);
  }
  controlAttention() {
    this.attentionControls.register(this.ctx, { id: "attention" });
  }
  recommend(source: RecommendedSource) {
    const owner = this.ctx.pluginOwner;
    // Only the build's own plugins: an installed one must not take it over,
    // even by claiming a "bundled" revision (provenance.ts).
    if (!owner || !isBundledOwner(owner))
      throw new Error(
        "A recommended agent setup must come from a bundled plugin",
      );
    const plugin = owner.id;
    if (typeof source !== "function")
      throw new Error("recommend needs a function");
    if (this.recommendSource || this.recommendClosed) {
      console.warn(
        `Plugin ${plugin}'s recommended agent setup is ignored: ${this.recommendSource ? "another plugin gives this launch's" : "it came after the setup was final"}`,
      );
      return;
    }
    this.recommendSource = { plugin, source };
    this.recommendCalled();
  }
  gatewayHarnesses(source: GatewayHarnessSource) {
    const plugin = this.bundledCaller("gatewayHarnesses");
    if (typeof source !== "function")
      throw new Error("gatewayHarnesses needs a function");
    if (this.harnessSource || this.harnessClosed) {
      console.warn(
        `Plugin ${plugin}'s gateway harnesses are ignored: ${this.harnessSource ? "another plugin gives this launch's" : "they came after start-up"}`,
      );
      return;
    }
    this.harnessSource = { plugin, source };
    this.harnessCalled();
  }
  /** This launch's harness list from the plugin that calls
   * `gatewayHarnesses`: undefined when bundled plugins started (or
   * `SOURCE_MS` passed) with none calling, none when its answer fails or
   * comes more than `SOURCE_MS` after the call. */
  protected async selectedHarnesses(): Promise<readonly string[] | undefined> {
    const status = this.ctx.pluginStatus as Context["pluginStatus"] | undefined;
    // Only a bundled plugin can call, so installed plugins still starting
    // never hold the access checks back.
    const started = () =>
      status?.bundledSettled
        ? status.bundledSettled()
        : (status?.settled?.() ?? true);
    // The wait for a call is capped from start-up; its answer gets its own
    // `SOURCE_MS` from the call, so a slow start-up never cuts it short.
    const disposed = new AbortController();
    this.ctx.effect(() => () => disposed.abort());
    const calling = new AbortController();
    const deadline = setTimeout(() => calling.abort(), SOURCE_MS);
    const call = () => calling.abort();
    disposed.signal.addEventListener("abort", call);
    const given = await new Promise<typeof this.harnessSource>((resolve) => {
      let stop = () => {};
      const check = () => {
        if (!this.harnessSource && !calling.signal.aborted && !started())
          return;
        stop();
        calling.signal.removeEventListener("abort", check);
        this.harnessCalled = () => {};
        this.harnessClosed = true;
        resolve(this.harnessSource);
      };
      this.harnessCalled = check;
      calling.signal.addEventListener("abort", check);
      stop = status?.subscribe(check) ?? stop;
      check();
    });
    clearTimeout(deadline);
    disposed.signal.removeEventListener("abort", call);
    if (!given) return undefined;
    const ended = new AbortController();
    const timer = setTimeout(() => ended.abort(), SOURCE_MS);
    const end = () => ended.abort();
    // Disposed while waiting for the call: the answer's wait is over too.
    if (disposed.signal.aborted) end();
    disposed.signal.addEventListener("abort", end);
    try {
      const answer: unknown = await Promise.race([
        (async () => given.source(ended.signal))(),
        new Promise((_, reject) => {
          const late = () => reject(new Error("it came too late"));
          if (ended.signal.aborted) late();
          ended.signal.addEventListener("abort", late);
        }),
      ]);
      const names = Array.isArray(answer) ? Array.from(answer) : undefined;
      if (
        !names ||
        names.length > 32 ||
        !names.every((name) => typeof name === "string" && HARNESS.test(name))
      )
        throw new Error("it is not a list of harness names");
      return freezeArray([...new Set<string>(names)]);
    } catch (error) {
      console.warn(
        `Plugin ${given.plugin}'s gateway harnesses were not used, so none are enabled`,
        error instanceof Error ? error.message : error,
      );
      return freezeArray([]);
    } finally {
      clearTimeout(timer);
      disposed.signal.removeEventListener("abort", end);
      ended.abort();
    }
  }
  registerModelRouter(router: ModelRouter) {
    this.bundledCaller("registerModelRouter");
    if (
      !router ||
      typeof router.id !== "string" ||
      typeof router.routes !== "function" ||
      typeof router.select !== "function" ||
      (router.subscribe !== undefined && typeof router.subscribe !== "function")
    )
      throw new Error("A model router needs an id, routes and select");
    this.modelRouters.register(this.ctx, router);
  }
  protected modelRoute(
    agent: Agent,
    type: RegisteredAgentType,
    trigger: Trigger,
    place: SessionPlace | undefined,
    pick: TurnPick,
    signal: AbortSignal,
  ) {
    return resolveModelRoute(
      {
        ownModels: this.ownModels,
        relay: (key) => this.relay(key),
        channelOf: (target, event) => this.channelOf(target, event),
        sessionPlace: (target, targetType, targetPlace) =>
          this.sessionPlace(target, targetType, targetPlace),
        conversationFolder: (key, targetPlace) =>
          this.conversationFolder(key, targetPlace),
      },
      agent,
      type,
      trigger,
      place,
      pick,
      signal,
    );
  }
  /** The calling plugin's id; throws unless it is bundled. */
  private bundledCaller(what: string) {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isBundledOwner(owner))
      throw new Error(`${what} is available only to bundled plugins`);
    return owner.id;
  }
  isReady() {
    this.bundledCaller("isReady");
    return this.readyNow();
  }
  async whenReady(signal?: AbortSignal) {
    this.bundledCaller("whenReady");
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      let off = () => {};
      const abort = () => {
        off();
        reject(signal?.reason);
      };
      const check = () => {
        if (!this.readyNow()) return;
        off();
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      signal?.addEventListener("abort", abort, { once: true });
      off = this.subscribe(check);
      check();
    });
  }
  switchable(agent: Agent) {
    this.bundledCaller("switchable");
    return this.canSwitch(agent);
  }
  switchableAgents() {
    this.bundledCaller("switchableAgents");
    const mine = new Map<string, Agent>();
    const { agents, running } = this.snapshot();
    for (const agent of [...agents, ...running])
      if (!mine.has(agent.pubkey) && this.canSwitch(agent))
        mine.set(agent.pubkey, agent);
    return [...mine.values()];
  }
  /** Saves a plugin's change to the agent's config from the copy it read, so
   * a stale one is refused, with its note when it gives one. */
  private savePlugin(
    agent: Agent,
    config: object,
    plugin: string,
    { note }: NoteChange,
  ) {
    if (note !== undefined) checkNote(note);
    if (note !== undefined && !noteId(plugin))
      throw new Error(`Plugin ${plugin}'s id can't hold a note`);
    if (
      agent.place !== "here" ||
      agent.unfinished ||
      agent.deleting ||
      agent.configProblem ||
      typeof agent.configBase?.settings !== "string"
    )
      throw new Error("This agent's settings can't be changed here now");
    // From the copy as it is now: one changed since it was read, here or by
    // sync, is refused before anything is saved.
    const now = this.liveAgent(agent.key);
    if (
      !now ||
      JSON.stringify(now.configBase) !== JSON.stringify(agent.configBase) ||
      JSON.stringify(now.config) !== JSON.stringify(agent.config)
    )
      throw new Error("This agent changed since it was read; read it again");
    return this.saveAs(agent.key, {
      config: note === undefined ? config : withNote(config, plugin, note),
      // Only the settings change, so only they are saved and checked.
      base: { settings: agent.configBase.settings },
    });
  }
  reserveVoice(key: AgentKey) {
    this.bundledCaller("reserveVoice");
    return runnersOf(this).reserveVoice(key);
  }
  async restartAgent(pubkey: string) {
    this.bundledCaller("restartAgent");
    const members = this.identities.filter(
      (agent) => agent.pubkey === pubkey && !agent.deleted,
    );
    const agent = members[0];
    if (!this.native || !agent) throw new Error("No such agent on this device");
    if (agent.protection)
      throw new Error("A protected agent can't be restarted here");
    const type = this.types().find((type) => type.key === agent.type);
    if (!type || type.remote)
      throw new Error("A hosted agent can't be restarted here");
    if (!type.retire)
      throw new Error("This agent's provider can't restart one agent");
    for (const member of members)
      if (await this.executions.inspect(member.key))
        throw new Error(
          "An agent on another execution target can't be restarted here",
        );
    await runnersOf(this).restart(agent.key, agent.name, async () => {
      for (const member of members) await type.retire?.(member.key);
      clearMcpFailures(pubkey);
    });
  }
  async switchToAutomatic(agent: Agent, options: NoteChange = {}) {
    const plugin = this.bundledCaller("switchToAutomatic");
    const config = (agent.config ?? {}) as Record<string, unknown>;
    if (!this.canSwitch(agent) || onRecommended(config))
      throw new Error("This agent can't be switched to Automatic");
    const previous: ModelSettings = Object.fromEntries(
      MODEL_FIELDS.flatMap((name) =>
        typeof config[name] === "string" && config[name]
          ? [[name, config[name]]]
          : [],
      ),
    );
    await this.savePlugin(agent, withRecommended(config), plugin, options);
    return { previous };
  }
  async restoreSettings(
    agent: Agent,
    previous: ModelSettings,
    options: NoteChange = {},
  ) {
    const plugin = this.bundledCaller("restoreSettings");
    // Not over a model the person picked since.
    if (!onRecommended(agent.config))
      throw new Error("This agent isn't on Automatic");
    const kept = Object.fromEntries(
      MODEL_FIELDS.flatMap((name) =>
        typeof previous?.[name] === "string" ? [[name, previous[name]]] : [],
      ),
    );
    const config = (agent.config ?? {}) as object;
    await this.savePlugin(
      agent,
      { ...offRecommended(config), ...kept },
      plugin,
      options,
    );
  }
  readNote(agent: Agent) {
    const plugin = this.bundledCaller("readNote");
    return noteOf(agent.config, plugin);
  }
  async setNote(agent: Agent, note: PluginNote | null) {
    const plugin = this.bundledCaller("setNote");
    // Clearing a note that isn't there changes nothing.
    if (note === null && !noteOf(agent.config, plugin)) return;
    await this.savePlugin(agent, (agent.config ?? {}) as object, plugin, {
      note,
    });
  }
  /** This launch's answer from the plugin that calls `recommend`, asked as
   * soon as it calls; nothing once plugins have started with none calling. */
  protected async recommendedAnswer(signal: AbortSignal) {
    signal.addEventListener("abort", () => {
      this.recommendClosed = true;
    });
    const status = this.ctx.pluginStatus as Context["pluginStatus"] | undefined;
    const given = await new Promise<typeof this.recommendSource>((resolve) => {
      let stop = () => {};
      const check = () => {
        if (
          !this.recommendSource &&
          !signal.aborted &&
          !(status?.settled?.() ?? true)
        )
          return;
        stop();
        this.recommendCalled = () => {};
        resolve(this.recommendSource);
      };
      this.recommendCalled = check;
      signal.addEventListener("abort", check, { once: true });
      stop = status?.subscribe(check) ?? stop;
      check();
    });
    if (!given || signal.aborted) return undefined;
    let answered = false;
    signal.addEventListener("abort", () => {
      if (!answered)
        console.warn(
          `Plugin ${given.plugin} gave no recommended agent setup in time; using this build's`,
        );
    });
    try {
      return await given.source(signal);
    } finally {
      answered = true;
    }
  }
}
