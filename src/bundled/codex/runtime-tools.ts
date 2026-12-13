// CodexRuntime methods: tools. A layer of the class in runtime.ts.
import { nativeHookState } from "./hooks";
import { isFinalMessage } from "../../buzz-mcp/session-tools";
import type { Delivery } from "../../features/agents/service";
import { isRetryableRead } from "../../features/relay/read-retry";
import { appClient, relayKeyOf } from "../../buzz-mcp/app-client";
import { readAuthorNames } from "../../features/agent-harness/author-names";
import type { Context } from "../../buzz-mcp/client";
import { callSessionTool, sessionTools } from "../../buzz-mcp/session-tools";
import { resolveModel, resolveEffort, type Config } from "./config";
import { unsupportedSynced } from "../../features/agents/agent-config";
import { conversationHistory } from "./history";
import {
  type AppServer,
  listModels,
  type ToolCall,
  type ToolReply,
} from "./rpc";
import type { Request, Active, TextRequest, Once } from "./runtime-types";
import {
  message,
  input,
  follow,
  addressed,
  placeOf,
  LINGER_POLL_MS,
  TITLE_MODEL,
  titlePrompt,
  TITLE_SCHEMA,
} from "./runtime-helpers";
import { CodexRuntimeCore } from "./runtime-core";

export abstract class CodexRuntimeTools extends CodexRuntimeCore {
  private shownKey(threadId: string, request: TextRequest) {
    return `${threadId}\0${request.conversation.channelId}\0${request.conversation.root ?? ""}`;
  }
  /** Keeps what a delivered turn's history gave its Codex thread. */
  protected keepShown(
    threadId: string | undefined,
    request: TextRequest,
    ids: string[],
  ) {
    if (!threadId || !ids.length) return;
    const key = this.shownKey(threadId, request);
    const shown = this.shown.get(key) ?? new Set<string>();
    for (const id of ids) shown.add(id);
    this.shown.set(key, shown);
  }
  protected async history(
    request: TextRequest,
    signal: AbortSignal,
    threadId: string | undefined,
    pending: string[],
  ) {
    signal.throwIfAborted();
    const reads = this.reads(request.agent.key);
    if (reads?.scope !== request.scope)
      throw new Error("The community changed");
    if (request.unaddressed) return "";
    try {
      // A chat its owner is still creating has nothing earlier to read.
      const starting = (await reads.channel(request.conversation.channelId))
        ?.starting;
      return await conversationHistory(
        request.event,
        request.conversation,
        (filters) =>
          starting ? Promise.resolve([]) : reads.read(filters, signal),
        reads,
        reads.workflowAuthority(),
        threadId
          ? {
              shown:
                this.shown.get(this.shownKey(threadId, request)) ?? new Set(),
              pending,
            }
          : undefined,
        request.agent.owner,
      );
    } catch (error) {
      // The relay session already retried; a slow relay costs the turn its
      // earlier messages, not the turn itself.
      if (signal.aborted || !isRetryableRead(error)) throw error;
      console.warn("Codex could not read the conversation", error);
      // Without history, the turn still names who asked.
      await readAuthorNames(reads, [request.event]);
      return "";
    }
  }
  /** The owner and author names a turn's event record shows. */
  protected people(request: Pick<Request, "agent">) {
    const reads = this.reads(request.agent.key);
    return {
      owner: request.agent.owner,
      names: reads?.authorNames?.bind(reads),
    };
  }
  // Tags the owner even when a sibling asked: tagging the sibling would wake
  // it, and two agents failing alike would wake each other without end.
  /** Posts a failure where the turn still owes an answer. The latest
   * conversation gets `content`; another a community turn took in gets a
   * generic retry notice, so one conversation's details stay out of it. */
  protected async publishOwed(active: Active, content: string) {
    const where = (taken: Request) =>
      `${taken.conversation.channelId}/${taken.replyRoot ?? ""}`;
    if (
      !active.reply.conversation.community &&
      active.requests.every((taken) => where(taken) === where(active.reply))
    )
      return void (await this.publish(active.reply, content));
    const owed = new Map<string, Request>();
    for (const taken of active.requests)
      if (taken.finalDelivery !== true) owed.set(where(taken), taken);
    const latest = where(active.reply);
    await Promise.all(
      [...owed].map(([key, taken]) =>
        this.publish(
          taken,
          key === latest
            ? content
            : "Codex could not finish this request. Send another mention to retry.",
        ),
      ),
    );
  }
  protected publish(request: Request, content: string) {
    if (request.unaddressed) return Promise.resolve();
    return request.agent.publish({
      kind: 9,
      content: this.explain(content),
      tags: [
        ["h", request.conversation.channelId],
        ...(request.replyRoot !== undefined
          ? [
              ...(request.sourceRoot
                ? [["e", request.sourceRoot, "", "root"]]
                : []),
              ["e", request.replyRoot, "", "reply"],
            ]
          : []),
        ["p", request.agent.owner],
      ],
    });
  }
  protected async tool(
    call: ToolCall,
    contextTokens?: number,
  ): Promise<ToolReply> {
    const entries = [...this.entries.values()];
    const matches = (turn?: { threadId?: string; turnId?: string }) =>
      turn?.threadId === call?.threadId && turn?.turnId === call?.turnId;
    const active = entries
      .flatMap((entry) => [...entry.lanes.values()])
      .map((lane) => lane.active)
      .find(matches);
    const once = active
      ? undefined
      : entries.flatMap((entry) => [...entry.onces]).find(matches);
    const turn = active ?? once;
    if (
      !turn ||
      call.namespace !== "buzz" ||
      !sessionTools(this.added()).some((tool) => tool.name === call.tool)
    )
      throw new Error("No active Buzz tool for this thread and turn");
    const signal = active
      ? AbortSignal.any([turn.signal, active.tools.signal])
      : turn.signal;
    const check = () => {
      signal.throwIfAborted();
      if (turn.finished) throw new Error("The Codex turn has ended");
    };
    check();
    if (
      !call.arguments ||
      typeof call.arguments !== "object" ||
      Array.isArray(call.arguments)
    )
      throw new Error("Buzz tool arguments must be an object");
    const args = call.arguments as Record<string, unknown>;
    const answering = active ? [...active.requests] : [];
    // Undefined uses the default destination; null is an explicit one that
    // answers no request in this turn.
    const community = active?.reply.settings.scope === "community";
    // Only a community turn or one spanning destinations picks a request by
    // its routing arguments; elsewhere a request ID only attributes the send.
    const spanning =
      community ||
      new Set(answering.map((taken) => taken.activityScope)).size > 1;
    const target =
      active &&
      spanning &&
      (call.tool === "send" || call.tool === "reply_in_subthread")
        ? addressed(
            args,
            answering,
            community,
            await placeOf(active.reply.agent, args, answering),
          )
        : undefined;
    const request = target ?? active?.reply;
    const owner = request ?? (once as Once);
    const { agent } = owner;
    const client = () =>
      appClient(agent, {
        // Each message it posts carries its thread's context size.
        contextTokens: () => contextTokens,
        // Its tool registry reviews every call, Buzz's dynamic tools included.
        ...(!this.target ? { nativeCall: check } : {}),
        nativeToolGate: true,
        // Execution-target reads come from somewhere other than this desktop;
        // suppress managed-attachment hints at publish so a remote source cannot
        // trigger local managed cleanup. No remote deletion is added.
        localAttachments: !this.target,
        protectionContext: async () => {
          const rpc =
            active?.rpc ??
            this.ownServers.get(agent.key)?.rpc ??
            this.server?.rpc;
          if (!rpc)
            throw new Error("The protected Codex session is unavailable");
          return rpc.request("thread/read", {
            threadId: call.threadId,
            includeTurns: true,
          });
        },
        relayAuthor: this.reads(agent.key)?.relayAuthor?.(),
        signingAuthority: relayKeyOf(this.reads(agent.key)),
        searchFrom: this.reads(agent.key)?.searchFrom?.(),
        read: (path) =>
          this.target
            ? this.target.readFile(path, { cwd: turn.workspace })
            : this.readAt(
                turn.workspace,
                path,
                signal,
                agent.protection?.processProtection,
              ),
        check,
        signal,
        callSignal: signal,
        memories: async (slug, strong) => {
          const listing = await this.memories(owner, signal, slug, strong);
          check();
          return listing;
        },
        remembered: () => {
          const reads = this.reads(agent.key);
          if (reads) this.memoryReads.forget(reads.connection, agent.pubkey);
        },
      });
    // A watch or timer turn has no default destination.
    const context: Context =
      request && !request.unaddressed
        ? {
            ...(request.session ? { session: request.session } : {}),
            channel: request.conversation.channelId,
            ...(request.toolRoot ? { root: request.toolRoot } : {}),
            ...(request.sourceRoot ? { sourceRoot: request.sourceRoot } : {}),
            ...(request.toolRoot && !request.conversation.root
              ? { wholeChannel: true }
              : {}),
            ...(request.conversation.topLevel &&
            !request.conversation.threadReplies
              ? { topLevel: true }
              : {}),
          }
        : {};
    const final = isFinalMessage(call.tool, args);
    // A turn spanning destinations answers each with its own final send.
    const settling =
      request?.conversation.community || spanning
        ? target === null
          ? []
          : answering.filter(
              (taken) => taken.activityScope === request?.activityScope,
            )
        : answering;
    const reply = await callSessionTool(
      () =>
        this.target
          ? {
              ...client(),
              media: async () => {
                this.target?.signal.throwIfAborted();
                throw new Error(
                  "Media download is unavailable for remote Codex agents.",
                );
              },
            }
          : client(),
      context,
      call.tool,
      args,
      this.added(),
    ).catch((error) => {
      if (final)
        for (const taken of settling)
          if (taken.finalDelivery !== true)
            taken.finalDelivery = new Error(message(error));
      throw error;
    });
    if (final) {
      for (const taken of settling) {
        taken.finalDelivery = true;
        taken.answered();
      }
    }
    return {
      success: true,
      contentItems:
        typeof reply === "string"
          ? [{ type: "inputText", text: reply }]
          : [
              {
                type: "inputImage",
                imageUrl: `data:${reply.type};base64,${reply.data}`,
              },
              ...(reply.text
                ? [{ type: "inputText" as const, text: reply.text }]
                : []),
            ],
    };
  }
  /** The agent's memory, or only entry `slug`, as its community's reads give
   * it. */
  private async memories(
    request: Pick<Request, "scope" | "agent">,
    signal: AbortSignal,
    slug?: string,
    strong?: boolean,
  ) {
    const { key, pubkey } = request.agent;
    const reads = this.reads(key);
    if (reads?.scope !== request.scope)
      throw new Error("Buzz is not connected to this community");
    const { connection } = reads;
    const listing = await this.memoryReads.read(
      reads,
      pubkey,
      signal,
      slug,
      strong,
    );
    signal.throwIfAborted();
    const current = this.reads(key);
    if (current?.scope !== request.scope || current.connection !== connection)
      throw new Error("Buzz is not connected to this community");
    return listing;
  }
  /** Stops the thread's shells. `linger` keeps looking that long: a command
   * a stopped turn was waiting on becomes a background terminal only just
   * after the turn ends. */
  protected async terminals(rpc: AppServer, threadId: string, linger = 0) {
    // Interrupt acknowledges the turn, not the death of separately grouped shells.
    try {
      await rpc.request("thread/backgroundTerminals/clean", { threadId });
      const until = Date.now() + linger;
      // clean acknowledges submission. Direct termination is the completion
      // barrier for any shells still reported by the server.
      for (let cursor: string | null = null; ; ) {
        const page: {
          data: { processId: string }[];
          nextCursor: string | null;
        } = await rpc.request("thread/backgroundTerminals/list", {
          threadId,
          limit: 100,
          cursor,
        });
        await Promise.all(
          page.data.map((terminal) =>
            rpc.request("thread/backgroundTerminals/terminate", {
              threadId,
              processId: terminal.processId,
            }),
          ),
        );
        cursor = page.nextCursor;
        if (cursor) continue;
        if (Date.now() >= until) break;
        await new Promise((resolve) => setTimeout(resolve, LINGER_POLL_MS));
      }
      const remaining = await rpc.request<{ data: unknown[] }>(
        "thread/backgroundTerminals/list",
        { threadId, limit: 1 },
      );
      if (remaining.data.length)
        throw new Error("Codex background terminals could not be stopped");
    } catch (error) {
      // A failed cleanup must not leave shells unreachable behind an idle lane.
      await rpc.close("background terminal cleanup");
      throw error;
    }
  }
  /** Titles a chat from its first message as Codex's own app does: one
   * structured turn on an ephemeral read-only thread, on its small title
   * model when the account has it. The host decides whether the chat takes it. */
  protected async offerTitle(
    rpc: AppServer,
    named: (title: string) => void,
    text: string,
    stopped: AbortSignal,
    // The conversation's thread settings: its workspace, model, and Codex
    // config. The title thread turns MCP servers, plugins and apps off
    // whatever the conversation allows.
    {
      cwd,
      model,
      config,
    }: Readonly<{
      cwd: string;
      model: string;
      config: Record<string, unknown>;
    }>,
  ) {
    const models = await listModels(rpc);
    const selected =
      models.find((row) => row.model === TITLE_MODEL) ??
      models.find((row) => row.model === model);
    if (!selected) return;
    const low = selected.supportedReasoningEfforts.some(
      (level) => level.reasoningEffort === "low",
    );
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(60_000)]);
    const turn: { threadId?: string; turnId?: string; finished: boolean } = {
      finished: false,
    };
    let reply = "";
    const followed = follow(rpc, signal, turn, (method, item) => {
      if (method === "item/completed" && item.type === "agentMessage")
        reply = item.text ?? "";
    });
    try {
      const started = await rpc.request<{ thread: { id: string } }>(
        "thread/start",
        {
          model: selected.model,
          cwd,
          approvalPolicy: "never",
          sandbox: "read-only",
          ephemeral: true,
          config: {
            ...config,
            mcp_servers: Object.fromEntries(
              Object.entries(
                (config.mcp_servers ?? {}) as Record<
                  string,
                  Record<string, unknown>
                >,
              ).map(([name, server]) => [name, { ...server, enabled: false }]),
            ),
            "features.plugins": false,
            "features.apps": false,
            ...(this.ordinary(rpc) && this.hooks
              ? { "hooks.state": await nativeHookState(rpc, cwd, false) }
              : {}),
          },
        },
      );
      turn.threadId = started.thread.id;
      await rpc.request("turn/start", {
        threadId: turn.threadId,
        input: input(titlePrompt(text)),
        model: selected.model,
        ...(low ? { effort: "low" } : {}),
        outputSchema: TITLE_SCHEMA,
      });
      if ((await followed.completed) !== "completed" || stopped.aborted) return;
      const title = (JSON.parse(reply) as { title?: unknown }).title;
      if (typeof title === "string" && title.trim()) named(title.trim());
    } finally {
      followed.stop();
      if (turn.threadId)
        await rpc
          .request("thread/unsubscribe", { threadId: turn.threadId })
          .catch(() => undefined);
    }
  }

  /** The model and effort a turn runs on: `pick`'s when available. */
  protected async turnModel(
    rpc: AppServer,
    settings: Config,
    pick: Readonly<{ model?: string; effort?: string }>,
    synced?: Delivery["synced"],
  ) {
    const models = await listModels(rpc);
    const own = resolveModel(settings.model, models);
    // Model and effort are per turn, so a pick changes nothing after it.
    const picked = models.find((row) => row.model === pick.model);
    const selected = picked ?? models.find((row) => row.model === own);
    if (!selected)
      throw new Error(
        "The selected Codex model is unavailable. Choose an available model in Settings.",
      );
    const model = selected.model;
    // A picked model may not support the configured effort.
    const effort = resolveEffort(selected, pick.effort, settings.effort);
    // A synced effort is the agent's on every device: never run another.
    const kept = synced?.effort;
    if (kept && !pick.model && !pick.effort && effort !== kept)
      throw new Error(unsupportedSynced("effort", kept, `Codex's ${model}`));
    return { model, effort };
  }
}
