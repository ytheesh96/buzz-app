// CodexRuntime methods: delivery. A layer of the class in runtime.ts.
import { NO_PROJECT } from "../../features/agent-harness/project";
import {
  COMMUNITY_SESSION,
  rememberCommunitySource,
} from "../../features/agent-harness/session-scope";
import { isHuddleRoom } from "../../features/huddle/lifecycle";
import type { WorkOutcome } from "../../features/agents/local-activity";
import {
  mentionAuthority,
  workflowOf,
} from "../../features/agents/owner-attestation";
import { turnOf } from "../../features/agent-harness/plugin-wake";
import { workflowMarked } from "../../features/agents/reads";
import type { Delivery } from "../../features/agents/service";
import { threadReference } from "../../features/relay/thread-reference";
import {
  project,
  readCanvas,
  worksElsewhere,
} from "../../features/agent-harness/project";
import {
  referencedFolders,
  referencedSkills,
} from "../../features/agent-harness/referenced-folders";
import { validWorkspace } from "./config";
import { rootOf, turnInput } from "./prompt";
import { Refused } from "./rpc";
import type { Active, TextRequest } from "./runtime-types";
import {
  scopedKey,
  message,
  laneFor,
  HANDOVER_MS,
  gatewayMark,
  input,
  noteOf,
  restoreNotes,
} from "./runtime-helpers";
import { CodexRuntimeServers } from "./runtime-servers";

export abstract class CodexRuntimeDelivery extends CodexRuntimeServers {
  run(delivery: Delivery): Promise<void> {
    return this.admitDelivery(delivery);
  }
  private async admitDelivery(
    delivery: Delivery,
    reserved = false,
    admittedDeferred = false,
  ): Promise<void> {
    if (this.disposed) throw new Error("Codex runtime is disposed");
    delivery.signal.throwIfAborted();
    const { trigger, agent } = delivery;
    // Unaddressed watches and timers come as standalone turns (`runOnce`).
    if (
      trigger.type !== "mention" &&
      trigger.type !== "attention" &&
      trigger.type !== "plugin"
    )
      return delivery.ignored?.();
    // A wake is not a message to check: a plugin's is the owner's installed
    // code, and the agent's own handoff comes from a turn already acting
    // for the owner.
    const wake = trigger.type !== "mention" ? trigger : undefined;
    // A workflow's mention waits out a reconnect; the check below decides.
    const ready =
      trigger.type === "mention" && workflowMarked(trigger.event, agent.owner)
        ? this.readyReads
        : undefined;
    const reads = ready
      ? await ready(agent, delivery.signal, delivery.channelId)
      : this.reads(agent.key);
    if (ready) {
      delivery.signal.throwIfAborted();
      if (delivery.current && !delivery.current()) return delivery.ignored?.();
    }
    if (trigger.type === "mention") {
      const authority = await mentionAuthority(
        trigger.event,
        agent.owner,
        workflowOf(reads, agent.pubkey),
      );
      if (authority !== "owner") return delivery.ignored?.(authority);
    }
    delivery.signal.throwIfAborted();
    if (!reads) throw new Error("Connect to the agent's community first");
    const channelId = delivery.channelId;
    if (!channelId) throw new Error("The event has no unambiguous channel");
    const configuredSettings = this.resolveConfig(delivery.config);
    if (configuredSettings.scope === "community" && !reserved)
      return this.controls.admit(
        `${agent.key}/${scopedKey("community", COMMUNITY_SESSION)}`,
        delivery,
        (accepted, deferred) => this.admitDelivery(accepted, true, deferred),
      );
    const channel = await reads.channel(channelId);
    const solo = await reads.soloChat(agent.owner, channelId, delivery.signal);
    const huddle = isHuddleRoom(channel?.about);
    // Where the host placed it. A Huddle room is Codex's own reason to
    // answer at the top level.
    const turn = turnOf(trigger, delivery, channelId, solo || huddle);
    if (!turn) return delivery.ignored?.();
    const { event } = turn;
    const topLevel = turn.topLevel || huddle;
    // Only a Solo chat's Canvas is handed over.
    const canvas = reads.canvas?.bind(reads);
    const [canvasRead, folders] = await Promise.all([
      solo
        ? readCanvas(canvas && (() => canvas(channelId, agent.owner)))
        : undefined,
      referencedFolders(event, agent.owner, reads.scope),
    ]);
    const skills = referencedSkills(event, agent.owner, agent.pubkey);
    // The Canvas states the rule for its folders from whether the
    // conversation has one of its own, which a plugin can assign as its
    // session is admitted. A turn renders it again for where it works.
    // A community session works in the agent's workspace, as
    // `conversationPlace` has it, whatever folder the chat kept.
    const canvasProjectOf = (
      elsewhere = worksElsewhere(
        configuredSettings.scope === "community"
          ? undefined
          : // A Solo chat is one conversation, with no thread root.
            this.folder(reads.scope, agent.key, channelId),
        agent.promptSections?.(channelId),
      ),
    ) => canvasRead && project(canvasRead.text, elsewhere);
    const projectOf = (elsewhere?: boolean) =>
      [
        configuredSettings.scope === "community"
          ? undefined
          : canvasProjectOf(elsewhere)?.section,
        folders.section,
        skills,
      ]
        .filter(Boolean)
        .join("\n\n") || undefined;
    const canvasProject = canvasProjectOf();
    const projectText = projectOf();
    // A stop during the reads deleted this agent's entry; recreating it would
    // reopen the agent.
    delivery.signal.throwIfAborted();
    const route =
      !channel?.dm && !topLevel
        ? await delivery.routeConversation?.(
            {
              source: {
                channelId,
                ...(wake?.root
                  ? { root: wake.root }
                  : !wake
                    ? { root: rootOf(event) }
                    : {}),
              },
              conversation: {
                channelId,
                ...(configuredSettings.scope === "community"
                  ? { community: true }
                  : configuredSettings.scope === "thread"
                    ? { root: rootOf(event) }
                    : {}),
              },
            },
            delivery.signal,
          )
        : undefined;
    const settings =
      route && configuredSettings.scope !== "thread"
        ? { ...configuredSettings, scope: "thread" as const }
        : configuredSettings;
    const toolRoot =
      channel?.dm || topLevel ? undefined : (route?.parent ?? rootOf(event));
    const root =
      route?.parent ?? (settings.scope === "channel" ? undefined : toolRoot);
    delivery.signal.throwIfAborted();
    const conversationKey = scopedKey(settings.scope, channelId, root);
    await rememberCommunitySource(
      this.storage,
      agent.key,
      settings.scope === "community" ? COMMUNITY_SESSION : channelId,
      channelId,
    );
    const sourceRoot = route?.parent ?? (wake ? wake.root : rootOf(event));
    const admission = (deferred: boolean) =>
      delivery.prepareSession?.(
        {
          source: {
            channelId,
            ...(!channel?.dm && sourceRoot ? { root: sourceRoot } : {}),
          },
          conversation: {
            channelId,
            ...(settings.scope === "community"
              ? { community: true }
              : root
                ? { root }
                : {}),
          },
        },
        deferred,
      );

    if (await this.inspect?.(agent.key)) {
      if (
        settings.scope !== "community" &&
        this.folder(reads.scope, agent.key, channelId, root)
      )
        throw new Error(
          "Conversation folders are unavailable for agents on an execution target",
        );
      const handoff = this.controls.deliver(
        `${agent.key}/${conversationKey}`,
        async (deferred) => {
          deferred ||= admittedDeferred;
          const handover = deferred && AbortSignal.timeout(HANDOVER_MS);
          const admitted = await admission(deferred);
          const runtime = await this.connection(
            agent.key,
            reads.scope,
            conversationKey,
            deferred ? undefined : delivery.signal,
          );
          if (reserved || !deferred) delivery.signal.throwIfAborted();
          const lifetime = deferred ? runtime.target?.signal : delivery.signal;
          if (!lifetime)
            throw new Error("The remote Codex lifetime is unavailable");
          // Held work's deadline passed while it waited, so its hand-over
          // gets its own from now; the turn itself outlives it.
          const accepted = handover
            ? AbortSignal.any([lifetime, handover])
            : lifetime;
          await runtime.run({
            ...delivery,
            routeConversation: async () => route,
            ...(admitted
              ? { session: admitted.session, sessionContext: admitted.context }
              : {}),
            signal: accepted,
          });
        },
      );
      if (handoff.deferred && !reserved) {
        delivery.workingUntil(handoff.done);
        return;
      }
      return handoff.done;
    }
    if (this.disposed) throw new Error("Codex runtime is disposed");
    delivery.signal.throwIfAborted();
    let finishActivity!: (result: WorkOutcome) => void;
    const replied = new Promise<WorkOutcome>((resolve) => {
      finishActivity = resolve;
    });
    const answered = (stopped?: boolean) =>
      finishActivity(stopped ? { ok: true, stopped: true } : { ok: true });
    const failActivity = (error: string) =>
      finishActivity({ ok: false, error });
    delivery.workingUntil(replied);
    // Codex makes one more model call after a final send before its turn
    // ends; the agent is done working on this request once it has replied.
    const request: TextRequest = {
      scope: reads.scope,
      ...(wake ? { current: delivery.current } : {}),
      event,
      ...(!topLevel ? { replyRoot: route?.parent ?? rootOf(event) } : {}),
      ...(route ? { sourceRoot: route.root } : {}),
      ...(route?.turnContext ? { invocationContext: route.turnContext } : {}),
      ...(wake ? { wake } : {}),
      ...(delivery.wakeText ? { wakeText: delivery.wakeText } : {}),
      agent,
      settings,
      ...(toolRoot ? { toolRoot } : {}),
      ...(delivery.model ? { model: delivery.model } : {}),
      ...(delivery.effort ? { effort: delivery.effort } : {}),
      ...(delivery.route ? { route: delivery.route } : {}),
      ...(delivery.synced ? { synced: delivery.synced } : {}),
      activityScope: topLevel
        ? channelId
        : (route?.parent ??
          threadReference(event)?.rootId ??
          (channel?.dm ? channelId : event.id)),
      conversation: {
        channelId,
        name: channel?.name ?? channelId,
        ...(settings.scope === "community" ? { community: true } : {}),
        ...(root ? { root } : {}),
        ...(route ? { sourceRoot: route.root } : {}),
        ...(topLevel ? { topLevel } : {}),
        ...(topLevel && !solo && !huddle ? { threadReplies: true } : {}),
      },
      team: delivery.team ?? "",
      ...(delivery.session ? { session: delivery.session } : {}),
      ...(delivery.sessionContext
        ? { sessionContext: delivery.sessionContext }
        : {}),
      ...(canvasProject ? { canvas: canvasProject } : {}),
      ...(solo ? { solo: true } : {}),
      ...(projectText ? { project: `${projectText}\n` } : {}),
      projectAt: (elsewhere: boolean) => {
        const text = projectOf(elsewhere);
        return text && `${text}\n`;
      },
      answered,
      failActivity,
      ...(delivery.accepted ? { accepted: delivery.accepted } : {}),
      ...(delivery.step ? { step: delivery.step } : {}),
      ...(delivery.action ? { action: delivery.action } : {}),
      ...(delivery.acknowledged ? { acknowledged: delivery.acknowledged } : {}),
      ...(delivery.superseded ? { superseded: delivery.superseded } : {}),
      ...(trigger.type === "mention" && trigger.resumed
        ? { resumed: true }
        : {}),
      ...(solo && delivery.named ? { named: delivery.named } : {}),
      ...(delivery.gateway ? { gateway: delivery.gateway } : {}),
      ...(wake && delivery.gatewayFallback
        ? { gatewayFallback: delivery.gatewayFallback }
        : {}),
    };
    if (!validWorkspace(settings.workspace)) {
      failActivity(
        "Choose an absolute workspace path or ~/.buzz in Codex settings first.",
      );
      await this.publish(
        request,
        "Choose an absolute or ~/… workspace path in Codex settings first.",
      );
      return;
    }
    const key = conversationKey;
    const entry = this.entry(agent.key, request.scope);
    // Reserve the shared position before asynchronous admission can yield.
    const communityLane =
      settings.scope === "community" ? laneFor(entry, key, true) : undefined;
    const activeCommunityTurn = communityLane?.active;
    // A follow-up can steer across the shared session unless its conversation
    // already has a turn waiting. Keep that conversation's inputs in order.
    const nextCommunityTurn = communityLane?.queued
      .slice()
      .reverse()
      .find(
        ({ request: queued }) =>
          queued.conversation.channelId === request.conversation.channelId &&
          queued.replyRoot === request.replyRoot,
      );
    const incomingGateway = gatewayMark(request.gateway, !!communityLane);
    const communityTarget =
      nextCommunityTurn?.request ?? activeCommunityTurn?.reply;
    const targetGateway = nextCommunityTurn
      ? gatewayMark(nextCommunityTurn.request.gateway, true)
      : activeCommunityTurn?.gateway;
    const targetModel = nextCommunityTurn
      ? nextCommunityTurn.request.model
      : activeCommunityTurn?.model;
    const targetEffort = nextCommunityTurn
      ? nextCommunityTurn.request.effort
      : activeCommunityTurn?.effort;
    const queueCommunity =
      communityLane &&
      (!communityTarget ||
        (!nextCommunityTurn &&
          (activeCommunityTurn?.finished || activeCommunityTurn?.stopped)) ||
        communityLane.voice?.signal.aborted ||
        communityLane.voiceOpening ||
        communityTarget.unaddressed ||
        // Reserve incompatible deliveries immediately so later admissions
        // can see the actual queue while the current turn is still running.
        incomingGateway !== targetGateway ||
        (request.model && request.model !== targetModel) ||
        (request.effort && request.effort !== targetEffort));
    entry.waiting.add(request);
    this.source(agent.key, key, request);
    delivery.interruptible?.(() =>
      this.interrupt(entry, key, request, reserved),
    );
    const handoff = this.controls.deliver(
      `${agent.key}/${key}`,
      async (deferred) => {
        deferred ||= admittedDeferred;
        if (deferred) entry.abort.signal.throwIfAborted();
        else delivery.signal.throwIfAborted();
        const admitted = await admission(deferred);
        if (reserved && request.current?.() === false) {
          entry.waiting.delete(request);
          request.answered();
          return;
        }
        if (admitted) {
          request.session = admitted.session;
          if (admitted.context !== undefined)
            request.sessionContext = admitted.context;
          else delete request.sessionContext;
        }
        const admittedProject = projectOf();
        if (admittedProject) request.project = `${admittedProject}\n`;
        else delete request.project;
        const admittedCanvas = canvasProjectOf();
        if (admittedCanvas) request.canvas = admittedCanvas;
        else delete request.canvas;
        if (queueCommunity) return;
        const lane = laneFor(entry, key, false);
        if (lane.active || lane.queued.length || lane.behind) {
          const current = lane;
          let queued = false;
          const queue = () => {
            queued = true;
            this.start(request, key, current, entry);
          };
          const steer = async (active: Active) => {
            try {
              await active.ready;
              if (entry.abort.signal.aborted) {
                request.failActivity("Codex was stopped");
                return;
              }
              // Steering cannot carry a model or effort pick, so a
              // differing pick waits for this turn and runs as the next one.
              // Messages after it join that turn instead: steering would run
              // them first. A turn keeps the posting policy it was admitted
              // with, so a request in a Solo chat shared since, or the
              // reverse, waits for it too. A turn the owner stopped takes
              // nothing more.
              if (
                active.finished ||
                active.stopped ||
                (!communityLane && !request.solo !== !active.reply.solo) ||
                (request.model && request.model !== active.model) ||
                (request.effort && request.effort !== active.effort) ||
                // A steered request runs under the turn's frozen headers,
                // which name the turn's first message. A route change, a
                // change in attribution mode, or another thread in a
                // channel-scoped session requires its own turn.
                incomingGateway !== active.gateway
              ) {
                queue();
                return;
              }
              const shown: string[] = [];
              const context = await this.history(
                request,
                entry.abort.signal,
                active.threadId,
                shown,
              );
              const wake = request.wake && {
                ...request.wake,
                text: (await request.wakeText?.()) ?? request.wake.text,
              };
              if (entry.abort.signal.aborted) {
                request.failActivity("Codex was stopped");
                return;
              }
              if (active.finished || active.stopped) {
                queue();
                return;
              }
              if (request.current && !request.current()) {
                entry.waiting.delete(request);
                request.answered();
                return;
              }
              request.accepted?.();
              const project = communityLane
                ? entry.project.preview(
                    request.conversation.channelId,
                    request.solo ? request.canvas : NO_PROJECT,
                  ).section
                : undefined;
              // Queue acknowledgement cannot identify which input produced
              // subsequent items. Resume action evidence at the next turn.
              active.actionAmbiguous = true;
              if (active.adoptedVoice && communityLane)
                active.steeredVoice = true;
              const steered = active.rpc.request("turn/steer", {
                threadId: active.threadId,
                expectedTurnId: active.turnId,
                input: input(
                  `${context}${project ? `${project}\n\n` : ""}${(active.elsewhere === undefined ? request.project : request.projectAt?.(active.elsewhere)) ?? ""}${turnInput(request.agent.key, request.event, request.conversation, true, noteOf(request), wake, this.people(request))}`,
                ),
              });
              request.steering = steered.then(
                () => void delete request.steering,
                () => void delete request.steering,
              );
              await steered;
              this.keepShown(active.threadId, request, [
                ...shown,
                ...(request.wake ? [] : [request.event.id]),
              ]);
              if (communityLane && !(active.adoptedVoice && active.finished))
                entry.project.resolve(
                  request.conversation.channelId,
                  request.solo ? request.canvas : NO_PROJECT,
                );
              // A wake steering in from elsewhere leaves unaddressed sends
              // answering the turn's destination; a message moves them.
              if (
                !active.adoptedVoice &&
                (communityLane ||
                  !request.wake ||
                  (request.conversation.channelId ===
                    active.reply.conversation.channelId &&
                    request.replyRoot === active.reply.replyRoot))
              )
                active.reply = request;
              active.requests.push(request);
              entry.waiting.delete(request);
              this.touch(request, entry, key);
              this.acknowledgeActivity(active, request, true);
            } catch (error) {
              if (entry.abort.signal.aborted) {
                request.failActivity("Codex was stopped");
                return;
              }
              // A completion racing the request, or a turn that never
              // started, means this is the next ordinary turn.
              if (
                !active.turnId ||
                message(error) === "no active turn to steer"
              ) {
                queue();
                return;
              }
              // A refused steer took nothing in, so its notes are the next turn's.
              if (error instanceof Refused) restoreNotes(request);
              request.failActivity(
                `Steering was not accepted: ${message(error)}`,
              );
              await this.publish(
                request,
                `Steering was not accepted: ${message(error)}. Send another mention to continue.`,
              );
              // The running turn never took this request in, so nothing else
              // answers it: let go of its working hold now, not at that turn's end.
              request.answered();
            } finally {
              if (!queued) entry.waiting.delete(request);
            }
          };
          current.behind++;
          // Startup and history reads stay ordered without holding Agents delivery.
          const activeTarget = nextCommunityTurn
            ? nextCommunityTurn.active
            : activeCommunityTurn;
          const accepted = (
            activeTarget?.steering ??
            nextCommunityTurn?.steering ??
            current.steering
          )
            .then(async () => {
              if (activeTarget) return steer(activeTarget);
              // Behind a queued turn, a message joins it once it starts, so a
              // backlog clears in one turn rather than one turn per message.
              const active = await (nextCommunityTurn?.began ??
                current.queued.at(-1)?.began ??
                current.active);
              if (!active) return queue();
              const steered = steer(active);
              if (!nextCommunityTurn) {
                active.steering = Promise.all([
                  active.steering,
                  steered.catch(() => {}),
                ]).then(() => {});
              }
              await steered;
            })
            .finally(() => current.behind--);
          const settled = accepted.catch((error) =>
            console.error("Codex steering failed", error),
          );
          if (activeTarget) activeTarget.steering = settled;
          else if (nextCommunityTurn) nextCommunityTurn.steering = settled;
          else current.steering = settled;
          // Queued follow-ups wait without holding later deliveries.
          if (communityLane && !nextCommunityTurn) await settled;
          return;
        }
        this.start(request, key, lane, entry);
      },
    );
    if (queueCommunity)
      this.start(
        request,
        key,
        communityLane,
        entry,
        handoff.done.then(
          () => true,
          () => false,
        ),
      );
    const handed = handoff.done.catch((error) => {
      entry.waiting.delete(request);
      request.failActivity(message(error));
      throw error;
    });
    if (!handoff.deferred && !admittedDeferred) return handed;
    delivery.workingUntil(handed);
    void handed
      .catch(async (error) => {
        if (!entry.abort.signal.aborted)
          await this.publish(request, message(error));
      })
      .catch((error) => console.warn("Codex handover failed", error));
  }
}
