// CodexRuntime methods: threads. A layer of the class in runtime.ts.
import { openHookBridge } from "./hook-bridge";
import { nativeHookState } from "./hooks";
import { compactAt } from "../../features/agents/compact-at";
import {
  composeBase,
  sectionsKey,
  sectionUpdates,
  startedSections,
} from "../../features/agent-harness/sections/compose";
import { LAYOUT } from "../../features/agent-harness/sections";
import type { AgentKey } from "../../features/agents/membership";
import type { AgentHandle, Delivery } from "../../features/agents/service";
import { CREDENTIAL_ENV } from "../../features/host/service";
import { worksElsewhere } from "../../features/agent-harness/project";
import { addedKey } from "../../buzz-mcp/session-tools";
import type { Config } from "./config";
import { developerInstructions, sessionName, sessionPlace } from "./prompt";
import type { AppServer } from "./rpc";
import {
  ELSEWHERE,
  REMOTE_UNATTRIBUTED,
  unattributed,
  type ProviderConfig,
} from "./gateway";
import {
  codexTools,
  EMPTY_LIST,
  mcpToolNames,
  mcpValues,
  mcpPaused,
  startList,
  valuesOf,
} from "../../features/agents/mcp-servers";
import type { Entry, Server, Request, Saved, Loaded } from "./runtime-types";
import {
  resumable,
  continueSession,
  message,
  dynamicTools,
  baseFacts,
} from "./runtime-helpers";
import { releaseThread, bindStartup } from "./runtime-mcp";
import { CodexRuntimeConversations } from "./runtime-conversations";

export abstract class CodexRuntimeThreads extends CodexRuntimeConversations {
  /** What a thread for `agent` starts or resumes with in `workspace`, and the
   * model and effort its turn runs on: `pick`'s when available. */
  protected async prepare(
    rpc: AppServer,
    // Protected when it has a policy, bound or not yet.
    agent: Pick<
      AgentHandle,
      "key" | "name" | "pubkey" | "relay" | "owner" | "promptSections"
    > & {
      protection?: unknown;
    },
    settings: Config,
    workspace: string,
    pick: Readonly<{ model?: string; effort?: string }>,
    synced?: Delivery["synced"],
    /** The agent's workspace, when `workspace` is the conversation's folder. */
    home?: string,
    /** The conversation the thread is for; none for a one-off turn. */
    conversation?: Readonly<{ channelId: string; root?: string }>,
  ) {
    const normalized = await rpc.request<{
      config: ProviderConfig & {
        mcp_servers?: Record<string, Record<string, unknown>>;
        model_reasoning_summary?: string | null;
        features?: { hooks?: boolean; codex_hooks?: boolean };
      };
    }>("config/read", { cwd: workspace });
    const { model, effort } = await this.turnModel(rpc, settings, pick, synced);
    const own = normalized.config.mcp_servers ?? {};
    // A protected agent, or one whose list is paused, runs none of the
    // user's servers and none of its own; otherwise only the user's servers
    // the owner turned on run.
    // CLI overrides replace this table, so the user's servers go back in as
    // read; disabled ones still need a transport.
    const list =
      agent.protection || mcpPaused(settings)
        ? undefined
        : // Every config name, even one turned off, is kept from the
          // agent's servers: Codex merges an entry key by key over it.
          startList(settings, Object.keys(own));
    const on = new Set(list?.enabledInherited);
    const values = list?.servers.length ? await mcpValues(agent.pubkey) : {};
    const known = mcpToolNames(agent.pubkey);
    const mcp = {
      ...Object.fromEntries(
        Object.entries(own).map(([name, server]) => [
          name,
          on.has(name)
            ? // As read, less the fields it leaves unset.
              Object.fromEntries(
                Object.entries(server).filter(([, v]) => v !== null),
              )
            : {
                ...(typeof server.command === "string"
                  ? { command: server.command }
                  : { url: server.url }),
                enabled: false,
              },
        ]),
      ),
      // Values go in this message, which is where app-server takes them.
      ...Object.fromEntries(
        (list?.servers ?? []).map((s) => [
          s.name,
          s.transport === "stdio"
            ? {
                command: s.command,
                args: s.args,
                env: valuesOf(s, values),
                ...codexTools(s, known[s.name]),
              }
            : {
                url: s.url,
                http_headers: valuesOf(s, values),
                ...codexTools(s, known[s.name]),
              },
        ]),
      ),
    };
    const features = normalized.config.features;
    const disabled = (features?.hooks ?? features?.codex_hooks) === false;
    const hooks =
      !disabled && this.ordinary(rpc) && this.hooks
        ? await nativeHookState(rpc, workspace)
        : undefined;
    const hookAdapter =
      !disabled && this.ordinary(rpc) ? this.hooks : undefined;
    const bridge = hookAdapter
      ? await openHookBridge(hookAdapter.serve, (session, event, input) =>
          hookAdapter.run(agent.key, session, event, input),
        )
      : undefined;
    // Codex sets it on this thread's commands only; app-server has none.
    const credential = await rpc.toolCredential(agent);
    // Read once: what the thread is told and what its saved prompt shows
    // come from the same choices.
    const choices = agent.promptSections?.(
      conversation?.channelId,
      conversation?.root,
    );
    const base = composeBase(
      baseFacts(
        settings,
        home,
        conversation ? sessionPlace(conversation) : "standalone",
      ),
      choices,
    );
    const params = {
      model,
      cwd: workspace,
      developerInstructions: developerInstructions(agent, base.text),
      approvalPolicy: "never",
      // Matches Claude's bypassPermissions; only the owner's mentions and the
      // agent's own watches and timers start work.
      sandbox: "danger-full-access",
      config: {
        ...(hooks ? { "hooks.state": hooks } : {}),
        web_search: "disabled",
        mcp_servers: { ...mcp, ...bridge?.config },
        ...(settings.apps && !agent.protection
          ? {}
          : { "features.plugins": false, "features.apps": false }),
        ...(credential && {
          [`shell_environment_policy.set.${CREDENTIAL_ENV}`]: credential,
        }),
        // Codex compacts at the lower of this and its own limit.
        ...(compactAt(settings.compactAt) && {
          model_auto_compact_token_limit: compactAt(settings.compactAt),
        }),
      },
    };
    // Ask for reasoning summaries unless the user chose a summary mode.
    const summary = normalized.config.model_reasoning_summary
      ? {}
      : { summary: "auto" };
    return {
      params,
      model,
      effort,
      summary,
      bridge,
      base,
      choices,
      providers: normalized.config as ProviderConfig,
      mcp: { list: list ?? EMPTY_LIST, values },
    };
  }
  /** Why a gateway delivery ran without the Buzz context. */
  protected unheaded() {
    return this.target ? REMOTE_UNATTRIBUTED : ELSEWHERE;
  }
  /** A thread's key in its saved prompts. */
  protected promptKey(threadId: string) {
    return this.targetKey
      ? JSON.stringify([this.targetKey, threadId])
      : threadId;
  }

  /** The sections to save for `loaded`'s thread. Its saved prompt shows them
   * again when they changed since it last did; the binding has what it last
   * showed, as a seat's typed and spoken turns share one loaded thread. Only
   * the binding of this thread counts: a fresh replacement has shown none. */
  protected showSections(
    agentKey: AgentKey,
    entry: Entry,
    key: string,
    { threadId, fresh, sections, base, updates }: Loaded,
  ): Saved["sections"] {
    if (!sections) return undefined;
    const binding = entry.saved[key];
    const last =
      (binding?.threadId === threadId ? binding.sections?.shown : undefined) ??
      sections.shown;
    if (fresh || base.key === (last ?? sectionsKey(sections.parts)))
      return last ? { ...sections, shown: last } : sections;
    void this.prompts(agentKey).add(this.promptKey(threadId), {
      label: `base-section-updates ${new Date().toISOString()}`,
      // Without the block's tag lines, so it is shown under the label.
      text: updates
        ? updates.split("\n").slice(1, -1).join("\n")
        : "Every section is as the thread's base instructions give it.",
    });
    return { ...sections, shown: base.key };
  }

  /** Whether a thread that started with `sections` can be given `base`.
   * One from before its sections were kept cannot be told which of them
   * changed, so it starts fresh once. A remote thread is kept by design for
   * the owner's choices, as restarting it would stop the conversation with
   * a reset error: it keeps the sections it started with until the owner
   * chooses New. A plugin's text is not the owner's to wait for, so the
   * remote thread asks for New then. */
  protected keepsSections(
    sections: Saved["sections"],
    base: Pick<ReturnType<typeof composeBase>, "custom" | "plugin">,
  ) {
    return (
      !base.custom ||
      sections?.layout === LAYOUT ||
      (!!this.target && !base.plugin)
    );
  }

  /** Shared thread setup; a voice seat retains it between delegated turns. */
  async loadThread(
    request: Request,
    entry: Entry,
    key: string,
    signal: AbortSignal,
    server: Server,
    rpc: AppServer,
    voiceInstructions?: string,
  ) {
    const { settings, agent } = request;
    // The process host expands ~/… and creates the directory; Codex's RPC needs
    // an absolute path rather than shell-style home notation.
    const { cwd: workspace, home } = await this.conversationPlace(
      request.scope,
      agent.key,
      request.conversation,
      settings,
    );
    signal.throwIfAborted();
    const saved = entry.saved[key];
    const existing = resumable(saved, agent.protection);
    const prepared = await this.prepare(
      rpc,
      agent,
      settings,
      workspace,
      request,
      request.synced,
      home,
      request.conversation,
    );
    const { model, effort, summary, bridge, base, choices } = prepared;
    let { params } = prepared;
    if (voiceInstructions) {
      Object.assign(params.config, {
        "realtime.type": "conversational",
        "features.realtime_conversation": true,
      });
      params.developerInstructions += `\n${voiceInstructions}`;
    }
    // A voice seat retains its subscription; its turns use that setup.
    const { gateway } = request;
    const headed = this.gatewayParams(prepared, gateway);
    let notice = request.gatewayFallback?.notice;
    if (gateway && !headed) notice = this.unheaded();
    let threadId: string | undefined;
    try {
      // Resume restores the thread's tools, so one started with other added
      // tools starts fresh.
      const added = this.added();
      const tools = addedKey(added);
      const same =
        existing?.workspace === workspace && (existing.tools ?? "") === tools;
      const resuming = same && this.keepsSections(existing?.sections, base);
      /** The Buzz session a gateway thread runs under. */
      let binding = resuming ? existing.gateway : undefined;
      // The whole table replaces the provider's headers on every start and
      // resume; an ordinary resume after a released gateway turn drops them.
      const plainParams = params;
      const bind = (event: "resume" | "new_generation") => {
        // A new thread is a new Buzz session.
        if (event === "new_generation") binding = undefined;
        if (!gateway || !headed) return;
        // An unaddressed wake uses its own attribution even on a shared thread.
        const turnBinding = continueSession(
          gateway.route,
          request.unaddressed ? undefined : binding,
        ).binding;
        if (!request.unaddressed) binding = turnBinding;
        const routed = headed(turnBinding, gateway.turn);
        params = routed.ok ? routed.value : plainParams;
        notice = routed.ok
          ? request.gatewayFallback?.notice
          : unattributed(routed.message);
      };
      bind(resuming ? "resume" : "new_generation");
      type Started = { thread: { id: string; cwd: string } };
      const start = () =>
        rpc.request<Started>("thread/start", {
          ...params,
          dynamicTools: dynamicTools(added),
        });
      const resume = (threadId: string) =>
        rpc.request<Started>("thread/resume", {
          ...params,
          threadId,
          excludeTurns: true,
        });
      if (this.target && existing && !resuming)
        throw Object.assign(
          new Error(
            same
              ? "The base instructions of this conversation changed. Start a new session to continue."
              : "The Codex workspace or tools changed. Start a new session to continue.",
          ),
          { code: "EXECUTION_SESSION_RESET_REQUIRED" },
        );
      let started: Started;
      // Only a thread started here keeps what it started with.
      let fresh = !resuming;
      if (resuming) {
        const { threadId } = existing;
        await rpc.confirmThreadReleased(threadId);
        signal.throwIfAborted();
        const missing = (error: unknown) => {
          if (message(error) !== `no rollout found for thread id ${threadId}`)
            throw error;
          if (this.target)
            throw Object.assign(
              new Error(
                "The remote Codex session cannot be restored. Start a new session to continue.",
              ),
              { code: "EXECUTION_SESSION_RESET_REQUIRED" },
            );
        };
        // A thread saved before Buzz had its own Codex home is in the user's;
        // continue a copy, or start fresh if there is none.
        started = await resume(threadId)
          .catch(async (error) => {
            missing(error);
            await this.adopt(threadId);
            return resume(threadId);
          })
          .catch(async (error) => {
            missing(error);
            fresh = true;
            // A lost thread is a new Buzz session.
            bind("new_generation");
            return start();
          });
      } else started = await start();
      if (this.target && resuming && existing.pending) {
        const { pending: _, ...accepted } = existing;
        await this.save(request, entry, key, accepted);
      }
      threadId = started.thread.id;
      bridge?.bind(threadId);
      server.threads.set(threadId, agent.key);
      bindStartup(rpc, threadId, agent.pubkey, prepared.mcp);
      signal.throwIfAborted();
      await rpc.request("thread/name/set", {
        threadId: threadId,
        name: sessionName(agent, request.conversation),
      });
      // Only a thread started here has the current sections.
      const sections: Saved["sections"] = fresh
        ? startedSections(base.parts)
        : existing?.sections;
      const facts = baseFacts(
        settings,
        home,
        sessionPlace(request.conversation),
      );
      return {
        threadId,
        workspace,
        params,
        model,
        effort,
        summary,
        bridge,
        tools,
        saved,
        existing,
        resuming,
        fresh,
        base,
        facts,
        sections,
        // Where it works, which its Canvas states the rule from.
        elsewhere: worksElsewhere(home && workspace, choices),
        updates: fresh
          ? ""
          : sectionUpdates(existing?.sections, facts, choices),
        binding,
        notice,
      };
    } catch (error) {
      if (threadId) await releaseThread(rpc, threadId).catch(() => {});
      await bridge?.close();
      throw error;
    }
  }
}
