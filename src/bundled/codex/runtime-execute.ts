// CodexRuntime methods: execute. A layer of the class in runtime.ts.
import { ownerInstructions } from "../../features/agent-harness/plugin-instructions";
import { NO_PROJECT } from "../../features/agent-harness/project";
import { abortable } from "../../features/agent-harness/session-scope";
import type { openHookBridge } from "./hook-bridge";
import {
  composeBase,
  sectionUpdates,
} from "../../features/agent-harness/sections/compose";
import { EACH_TURN } from "../../features/agents/session-prompts";
import { turnContext, turnInput } from "./prompt";
import { Refused, RequestTimeout } from "./rpc";
import { unattributed } from "./gateway";
import type {
  Entry,
  Request,
  Active,
  TextRequest,
  Lane,
  Next,
} from "./runtime-types";
import {
  message,
  gatewayMark,
  input,
  noteOf,
  restoreNotes,
  follow,
  STOP_LINGER_MS,
  textOf,
  TurnFailed,
  shouldResetCodexThread,
} from "./runtime-helpers";
import { releaseThread, mcpContext } from "./runtime-mcp";
import { codexStep } from "./runtime-steps";
import { CodexRuntimeStandalone } from "./runtime-standalone";

export abstract class CodexRuntimeExecute extends CodexRuntimeStandalone {
  protected async execute(
    request: TextRequest | (Request & { adopted: string }),
    key: string,
    lane: Lane,
    entry: Entry,
    next?: Next,
  ) {
    const { adopted } = request;
    let ready!: () => void;
    let notReady!: (error: unknown) => void;
    let release!: () => void;
    const turnAbort = new AbortController();
    const voiceSignal = adopted !== undefined ? lane.voice?.signal : undefined;
    // No deadline of our own: a turn runs until Codex ends it.
    const signal = AbortSignal.any([
      entry.abort.signal,
      turnAbort.signal,
      ...(request.unaddressed ? [request.unaddressed.signal] : []),
      ...(voiceSignal ? [voiceSignal] : []),
    ]);
    const routing = this.routed(request.agent, signal);
    if (routing) await routing;
    if (signal.aborted) {
      // As a turn cancelled once started ends, without publishing.
      if (entry.abort.signal.aborted) request.failActivity("Codex was stopped");
      else {
        request.failActivity(message(signal.reason));
        if (request.unaddressed?.signal.aborted)
          this.status(request.agent.key, key, "Stopped");
      }
      return;
    }
    const server = this.open(request.agent);
    const active: Active = {
      rpc: server.rpc,
      ...(adopted !== undefined && lane.voice
        ? {
            threadId: lane.voice.loaded.threadId,
            turnId: adopted,
            adoptedVoice: true as const,
          }
        : {}),
      ready: new Promise((resolve, reject) => {
        ready = resolve;
        notReady = reject;
      }),
      released: new Promise((resolve) => {
        release = resolve;
      }),
      steering: next?.steering ?? Promise.resolve(),
      reply: request,
      finished: false,
      workspace: lane.voice?.loaded.workspace ?? request.settings.workspace,
      signal,
      tools: new AbortController(),
      requests: [request],
      activity: new Map(),
      gateway: gatewayMark(
        request.gateway,
        request.settings.scope === "community",
      ),
    };
    void active.ready.catch(() => undefined);
    lane.active = active;
    next?.begin(active);
    const { settings, agent } = request;
    // A community wake can report its deadline before Codex has stopped.
    const waitForNative = request.unaddressed !== undefined;
    const actions = new Set<string>();
    const earlyActions: { id: string; turnId: string; observedAt: number }[] =
      [];
    let actionReady = false;
    const reportAction = (event: (typeof earlyActions)[number]) => {
      if (
        event.turnId === active.turnId &&
        !active.actionAmbiguous &&
        !active.stopped &&
        !signal.aborted
      )
        request.action?.(event.id, event.observedAt);
    };
    const followed = follow(
      server.rpc,
      waitForNative ? undefined : signal,
      active,
      (method, item, turnId) => {
        if (signal.aborted) return;
        const step = method === "item/started" ? codexStep(item) : undefined;
        if (
          step &&
          turnId &&
          typeof item.id === "string" &&
          !actions.has(JSON.stringify([turnId, item.id]))
        ) {
          actions.add(JSON.stringify([turnId, item.id]));
          const event = { id: item.id, turnId, observedAt: Date.now() };
          // A stdout chunk can include items before the start reply's promise
          // continuation installs the receipt. Confirm its turn before crediting it.
          if (!actionReady) earlyActions.push(event);
          else reportAction(event);
        }
        if (step)
          for (const taken of active.activity.values())
            taken.step?.(step.tool, step.target, step.origin);
        if (method === "item/started" && item.command)
          this.status(agent.key, key, "Working", item.command);
        if (method === "item/completed" && item.type === "commandExecution")
          this.status(
            agent.key,
            key,
            "Working",
            `${item.command ?? ""}\n${item.aggregatedOutput ?? ""}`,
          );
      },
    );
    active.nativeCompleted = followed.completed;
    let hookBridge: Awaited<ReturnType<typeof openHookBridge>> | undefined;
    let explain: (() => string | undefined) | undefined;
    let turnFailed = false;
    let turnMayBeRunning = adopted !== undefined;
    /** The voice seat whose thread this turn runs on, if any. */
    let seat: Lane["voice"];
    let notice = request.gatewayFallback?.notice;
    try {
      const rpc = await server.opening;
      signal.throwIfAborted();
      const standaloneText = request.unaddressed
        ? await request.unaddressed.prompt()
        : undefined;
      if (
        request.unaddressed &&
        (standaloneText === undefined || !request.current?.())
      ) {
        active.finished = true;
        ready();
        return;
      }
      seat = lane.voice?.ending ? undefined : lane.voice;
      // A seat keeps its loaded thread between turns, and the owner can
      // change a section or the session scope meanwhile: its turns get the
      // sections as they are. Its lane fixes its place and folder.
      const facts = seat
        ? { ...seat.loaded.facts, scope: settings.scope }
        : undefined;
      const choices =
        seat &&
        agent.promptSections?.(
          request.conversation.channelId,
          request.conversation.root,
        );
      if (
        seat &&
        adopted === undefined &&
        !this.keepsSections(
          seat.loaded.sections,
          composeBase(facts ?? seat.loaded.facts, choices),
        )
      ) {
        // Typed work goes on in a fresh thread, which the seat joins next.
        // Its reply posts to this room, so the Huddle's own "Leave and
        // rejoin" comes after it.
        seat.end(
          new Error(
            "The base instructions changed, so voice stopped. Wait for the reply to your typed message before you leave, since a Huddle closes when its only person leaves",
          ),
        );
        seat = undefined;
      }
      const loaded =
        seat?.loaded ??
        (await this.loadThread(request, entry, key, signal, server, rpc));
      // A typed turn on a seat's thread still runs on its own picks.
      const { model, effort } =
        seat && adopted === undefined
          ? await this.turnModel(rpc, settings, request, request.synced)
          : loaded;
      const {
        threadId,
        workspace,
        params,
        summary,
        bridge,
        tools,
        saved,
        resuming,
        fresh,
        sections,
        binding,
      } = loaded;
      const base = seat && facts ? composeBase(facts, choices) : loaded.base;
      const updates =
        seat && facts
          ? sectionUpdates(sections, facts, choices)
          : loaded.updates;
      // The seat owns the subscription. The typed follower can claim its
      // native turn only once the typed request is about to be sent.
      if (!seat || adopted !== undefined || settings.scope !== "community")
        active.threadId = threadId;
      notice =
        seat && request.gateway
          ? unattributed(
              "The active voice session keeps its existing Codex configuration.",
            )
          : loaded.notice;
      // A refusal outside this turn does not explain how it ends.
      explain = server.explainer?.(threadId);
      active.workspace = workspace;
      active.elsewhere = loaded.elsewhere;
      active.model = model;
      active.effort = effort;
      // The seat owns its retained bridge; individual turns must not close it.
      hookBridge = seat ? undefined : bridge;
      if (request.adopted !== undefined) {
        ready();
      } else {
        const shown: string[] = [];
        const [context, memory] = await Promise.all([
          this.history(request, signal, threadId, shown),
          this.core(request.agent.key, signal),
        ]);
        const wake = request.wake && {
          ...request.wake,
          text: (await request.wakeText?.()) ?? request.wake.text,
        };
        const additionalContext = {
          ...turnContext(
            agent,
            settings,
            request.team,
            memory,
            this.repositories(request.scope),
            updates,
          ),
          ...(await mcpContext(server.rpc, threadId, signal)),
        };
        signal.throwIfAborted();
        if (request.current && !request.current()) {
          restoreNotes(request);
          request.answered();
          this.status(agent.key, key, "Idle");
          active.finished = true;
          ready();
          return;
        }
        if (this.target && !resuming)
          await this.save(request, entry, key, {
            pending: true,
            threadId,
            workspace,
            at: Date.now(),
            ...(tools ? { tools } : {}),
            ...(sections ? { sections } : {}),
          });
        if (active.rejectedSpeech) await active.rejectedSpeech;
        // Speech that would not stop closed this app-server: start again on a new one.
        const again =
          active.rejectedSpeech !== undefined &&
          rpc.exited &&
          request.current?.() !== false;
        if (
          again ||
          signal.aborted ||
          (request.current && !request.current())
        ) {
          if (this.target && !resuming) {
            // An empty remote thread has no rollout to resume on the next request.
            const { [key]: _, ...kept } = entry.saved;
            await this.storage.set(entry.storageKey, JSON.stringify(kept));
            entry.saved = kept;
          }
          signal.throwIfAborted();
          restoreNotes(request);
          if (again) active.requests = [];
          else {
            request.answered();
            this.status(agent.key, key, "Idle");
          }
          active.finished = true;
          ready();
          return again;
        }
        signal.throwIfAborted();
        request.accepted?.();
        // A folder assigned since it was admitted can differ from where
        // its thread works, which its Canvas states the rule from.
        if (active.elsewhere !== undefined && request.projectAt) {
          const placed = request.projectAt(active.elsewhere);
          if (placed) request.project = placed;
          else delete request.project;
        }
        if (settings.scope === "community")
          request.project =
            [
              entry.project.preview(
                request.unaddressed
                  ? undefined
                  : request.conversation.channelId,
                request.solo ? request.canvas : NO_PROJECT,
              ).section,
              request.project,
            ]
              .filter(Boolean)
              .join("\n\n") + "\n\n";
        active.threadId = threadId;
        const turnParams = {
          threadId: active.threadId,
          input: input(
            (standaloneText === undefined
              ? undefined
              : [
                  `<context>\n${JSON.stringify({ agent: agent.key, session_scope: "community" })}\n</context>`,
                  request.project,
                  standaloneText,
                  ownerInstructions(undefined, true),
                ]
                  .filter(Boolean)
                  .join("\n\n")) ??
              `${context}${request.project ?? ""}${turnInput(request.agent.key, request.event, request.conversation, false, noteOf(request), wake, this.people(request))}`,
          ),
          model,
          effort,
          ...summary,
          // Application context is a developer message that updates on each turn.
          additionalContext,
        };
        // A lost start reply can leave an accepted turn running without its ID.
        turnMayBeRunning = true;
        const turn = await rpc
          .request<{ turn: { id: string } }>("turn/start", turnParams)
          .catch(async (error: unknown) => {
            if (error instanceof Refused) {
              if (!active.turnId) turnMayBeRunning = false;
              if (this.target && !resuming) {
                const { [key]: _, ...kept } = entry.saved;
                await this.storage.set(entry.storageKey, JSON.stringify(kept));
                entry.saved = kept;
              }
            }
            throw error;
          });
        if (settings.scope === "community")
          entry.project.resolve(
            request.unaddressed ? undefined : request.conversation.channelId,
            request.solo ? request.canvas : NO_PROJECT,
          );
        active.turnId = turn.turn.id;
        this.keepShown(threadId, request, [
          ...shown,
          ...(request.wake ? [] : [request.event.id]),
        ]);
        const session = this.promptKey(threadId);
        // A seat's turns get the sections as they are now, also on the
        // fresh thread it loaded.
        const saving = this.showSections(agent.key, entry, key, {
          ...loaded,
          fresh: fresh && !seat,
          base,
          updates,
        });
        if (fresh)
          void this.prompts(agent.key).save(session, [
            {
              label: "base",
              text: params.developerInstructions,
            },
            {
              label: EACH_TURN,
              text: Object.values(additionalContext)
                .map(({ value }) => value)
                .join(""),
            },
          ]);
        this.acknowledgeActivity(active, request);
        actionReady = true;
        for (const event of earlyActions) reportAction(event);
        earlyActions.length = 0;
        // A conversation new to this agent: name its Solo chat meanwhile.
        if (request.named && !saved && !server.protection)
          void this.offerTitle(
            rpc,
            request.named,
            textOf(request.event, request.agent.name),
            entry.abort.signal,
            params,
          ).catch((error) => {
            if (!entry.abort.signal.aborted)
              console.warn("Codex could not title the chat", error);
          });
        // Empty threads have no resumable rollout until a user turn is accepted.
        await this.save(request, entry, key, {
          threadId,
          workspace,
          at: Date.now(),
          ...(tools ? { tools } : {}),
          ...(agent.protection
            ? { protection: agent.protection.stateKey }
            : {}),
          ...(saving ? { sections: saving } : {}),
          ...(binding ? { gateway: binding } : {}),
        });
        ready();
        this.status(agent.key, key, "Working");
      }
      const status = await (waitForNative
        ? abortable(followed.completed, signal)
        : followed.completed);
      await active.steering;
      // Closing the seat after Codex completed does not undo its spoken reply.
      if (adopted === undefined || !active.finished) signal.throwIfAborted();
      if (status === "interrupted" && active.stopped) {
        for (const taken of active.requests) taken.answered(true);
        await this.terminals(rpc, threadId, STOP_LINGER_MS);
        this.status(agent.key, key, "Stopped", notice);
      } else if (status === "interrupted") {
        for (const taken of active.requests)
          taken.failActivity("Codex’s turn was interrupted");
        await this.terminals(rpc, threadId);
        await this.publishOwed(
          active,
          "Codex’s turn was interrupted. Send another mention to continue.",
        );
        this.status(agent.key, key, "Interrupted");
      } else {
        const failed = active.requests.find(
          (taken) => taken.finalDelivery instanceof Error,
        )?.finalDelivery;
        if (failed instanceof Error) throw failed;
        // A turn may end without a reply when there is nothing new to say.
        for (const taken of active.requests) taken.answered();
        this.status(agent.key, key, "Idle", notice);
      }
    } catch (error) {
      turnFailed = true;
      // Refused before any turn began, it took nothing in.
      if (error instanceof Refused && !active.turnId) restoreNotes(request);
      const ended = active.finished;
      const drainingWake = waitForNative && signal.aborted;
      if (!drainingWake) active.finished = true;
      notReady(error);
      await active.steering;
      for (const taken of active.requests) taken.failActivity(message(error));
      // Other agents share the server, so even a stopped agent interrupts
      // its turn rather than ending the process.
      if (
        signal.aborted &&
        (!ended || drainingWake) &&
        active.threadId &&
        active.turnId
      ) {
        if (drainingWake) {
          await this.drainInterruptedTurn(
            server.rpc,
            active.threadId,
            active.finished
              ? undefined
              : { id: active.turnId, completed: followed.completed },
          );
        } else {
          try {
            await server.rpc.request("turn/interrupt", {
              threadId: active.threadId,
              turnId: active.turnId,
            });
            turnMayBeRunning = false;
            await this.terminals(server.rpc, active.threadId);
          } catch {
            await server.rpc.close("turn interrupt");
          }
        }
      }
      active.finished = true;
      const why = explain?.();
      if (
        voiceSignal?.aborted &&
        !entry.abort.signal.aborted &&
        !active.stopped
      ) {
        const unanswered = new Map<string, Request>();
        for (const taken of active.requests)
          if (taken.event && taken.finalDelivery !== true)
            unanswered.set(taken.activityScope, taken);
        await Promise.all(
          [...unanswered.values()].map((taken) =>
            this.publish(
              taken,
              "The Huddle ended before Codex could answer this request. Send another mention to continue.",
            ),
          ),
        ).catch((failure) =>
          console.error("Codex could not publish its failure", failure),
        );
      }
      if (!signal.aborted) {
        const reset =
          error instanceof TurnFailed &&
          shouldResetCodexThread(error.turnError);
        if (reset) {
          // The next mention starts a new Codex thread, not this refused one.
          const { [key]: _, ...kept } = entry.saved;
          entry.saved = kept;
          await this.storage
            .set(entry.storageKey, JSON.stringify(kept))
            .catch((failure) =>
              console.error("Codex could not forget its thread", failure),
            );
          // A seat would keep sending typed work to the refused thread.
          if (lane.voice && lane.voice.loaded.threadId === active.threadId)
            lane.voice.end(
              new Error(
                "Codex started a fresh session. Join the huddle again to use it.",
              ),
            );
        }
        const reason = `Codex could not finish: ${message(error)}.${
          reset ? " Your next mention starts a fresh Codex session." : ""
        }`;
        await this.publishOwed(active, reason).catch((failure) =>
          console.error("Codex could not publish its failure", failure),
        );
        // The denied input may have shaped the provider's reason, so it shows
        // only on the owner's Activity tab, never in the thread agents read.
        this.status(
          agent.key,
          key,
          "Needs attention",
          why ? `${reason} Reason: ${why}` : reason,
        );
      }
    } finally {
      for (const taken of active.requests)
        taken.failActivity("Codex ended without a final reply");
      // A turn Codex took in has ended, however it ended.
      if (active.turnId && !entry.abort.signal.aborted)
        this.touch(request, entry, key);
      if (active.restoringVoicePolicy) await active.restoringVoicePolicy;
      else if (
        (adopted === undefined || active.steeredVoice) &&
        settings.scope === "community" &&
        lane.active === active &&
        lane.voice &&
        !lane.voice.signal.aborted
      )
        await lane.voice.restore().catch(() => {});
      turnAbort.abort(new Error("The Codex turn has ended"));
      try {
        // Loaded-thread rejoin ignores config overrides while subscribed.
        if (active.threadId && !seat)
          await releaseThread(server.rpc, active.threadId).catch(
            async (error) => {
              if (turnMayBeRunning && !followed.sawCompletion)
                return server.rpc.close("thread unsubscribe");
              if (
                !turnFailed &&
                (this.server === server ||
                  this.ownServers.get(agent.key) === server)
              )
                this.status(agent.key, key, "Needs attention", message(error));
              if (error instanceof RequestTimeout)
                await server.rpc.closeIfUnresponsive();
            },
          );
      } finally {
        followed.stop();
        try {
          await hookBridge?.close();
          if (active.voiceRetirement)
            await active.voiceRetirement.catch(() => {});
        } finally {
          if (lane.active === active) {
            delete lane.active;
            if (
              request.unaddressed?.signal.aborted &&
              !entry.abort.signal.aborted
            )
              this.status(agent.key, key, "Stopped");
          }
          release();
        }
      }
    }
  }
}
