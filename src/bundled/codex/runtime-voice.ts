// CodexRuntime methods: voice. A layer of the class in runtime.ts.
import { NO_PROJECT } from "../../features/agent-harness/project";
import {
  COMMUNITY_SESSION,
  abortable,
  rememberCommunitySource,
} from "../../features/agent-harness/session-scope";
import { openVoice } from "./voice";
import type {
  AgentHandle,
  AgentVoiceSeat,
  AgentVoiceConnection,
} from "../../features/agents/service";
import { abortable as readUntilAborted } from "../../features/agent-harness/core-memory";
import { turnNote } from "../../buzz-mcp/session-tools";
import { validWorkspace } from "./config";
import {
  unsupportedSynced,
  unverifiedSynced,
} from "../../features/agents/agent-config";
import { contextText } from "./prompt";
import { listVoices } from "./rpc";
import type { Request, Active, Loaded } from "./runtime-types";
import { scopedKey, message, laneFor } from "./runtime-helpers";
import { releaseThread } from "./runtime-mcp";
import { CodexRuntimeExecute } from "./runtime-execute";

export abstract class CodexRuntimeVoice extends CodexRuntimeExecute {
  voice(
    seat: AgentVoiceSeat,
    agent: AgentHandle,
  ): Promise<AgentVoiceConnection> {
    return this.openVoice(seat, agent);
  }
  private async openVoice(
    seat: AgentVoiceSeat,
    agent: AgentHandle,
    finishPreemption?: () => Promise<void>,
  ): Promise<AgentVoiceConnection> {
    if (this.disposed) throw new Error("Codex runtime is disposed");
    seat.signal.throwIfAborted();
    // Protection is not known to review realtime input, so voice refuses it.
    if (seat.agent.protection || agent.protection)
      throw new Error("Voice is unavailable for protected agents");
    // Voice runs on this computer; a plugin execution target has no voice seat.
    if (await this.inspect?.(agent.key))
      throw new Error("Voice is unsupported for agents on an execution target");
    seat.signal.throwIfAborted();
    const reads = this.reads(agent.key);
    if (!reads) throw new Error("Connect to the agent's community first");
    const settings = this.resolveConfig(seat.config);
    if (!validWorkspace(settings.workspace))
      throw new Error("Choose an absolute Codex workspace first");
    const { channelId } = seat.conversation;
    const key = scopedKey(settings.scope, channelId);
    if (settings.scope === "community" && !finishPreemption) {
      let connection: AgentVoiceConnection | undefined;
      // Previously queued work can take the native lane before voice.
      const failed = new AbortController();
      let interrupted = Promise.resolve();
      let interrupting: Active | undefined;
      const interrupt = () => {
        if (seat.signal.aborted) return;
        const entry = this.entries.get(agent.key);
        const active = entry?.lanes.get(key)?.active;
        if (entry && active && !active.finished && active !== interrupting) {
          interrupting = active;
          interrupted = this.interruptForVoice(entry, key, active);
          void interrupted.catch((error) => failed.abort(error));
        }
      };
      const off = this.subscribe(interrupt);
      interrupt();
      const handoff = this.controls.deliver(
        `${agent.key}/${key}`,
        async (_deferred, signal) => {
          await interrupted;
          connection = await this.openVoice(
            {
              ...seat,
              signal: AbortSignal.any([seat.signal, signal, failed.signal]),
            },
            agent,
            () => {
              off();
              return interrupted;
            },
          );
        },
        true,
      );
      try {
        await abortable(
          handoff.done,
          AbortSignal.any([seat.signal, failed.signal]),
        );
      } catch (error) {
        handoff.cancel();
        void handoff.done.catch(() => {});
        throw error;
      } finally {
        off();
      }
      if (!connection) throw new Error("Voice startup was interrupted");
      return connection;
    }
    const routing = this.route(agent);
    if (routing) await routing;
    await rememberCommunitySource(
      this.storage,
      agent.key,
      settings.scope === "community" ? COMMUNITY_SESSION : channelId,
      channelId,
    );
    seat.signal.throwIfAborted();
    const entry = this.entry(agent.key, reads.scope);
    let lane = laneFor(entry, key, settings.scope === "community");
    // An ending seat closes after the typed work queued behind it; a rejoin
    // waits for that instead of being refused.
    const ending = lane.voice?.ending;
    if (ending) {
      await abortable(
        ending.catch(() => {}),
        seat.signal,
      );
      lane = laneFor(entry, key, settings.scope === "community");
    }
    if (lane.voice || lane.voiceOpening)
      throw new Error("This conversation already has a voice seat");
    lane.voiceOpening = true;
    try {
      const active = lane.active;
      if (active && !finishPreemption)
        await this.interruptForVoice(entry, key, active);
    } catch (error) {
      delete lane.voiceOpening;
      if (
        !lane.active &&
        !lane.queued.length &&
        !lane.behind &&
        !lane.voice &&
        entry.lanes.get(key) === lane
      )
        entry.lanes.delete(key);
      throw error;
    }
    const abort = new AbortController();
    const signal = AbortSignal.any([
      seat.signal,
      entry.abort.signal,
      abort.signal,
    ]);
    const request: Request = {
      scope: reads.scope,
      agent,
      settings,
      team: seat.team ?? "",
      ...(seat.synced ? { synced: seat.synced } : {}),
      activityScope: channelId,
      conversation: {
        channelId,
        name: reads.channelLabel(channelId)?.name ?? channelId,
        ...(settings.scope === "community" ? { community: true } : {}),
        topLevel: true,
      },
      answered() {},
      failActivity: (reason) => {
        if (reason !== "Codex ended without a final reply")
          this.status(agent.key, key, "Needs attention", reason);
      },
    };
    const server = this.open(agent);
    let loaded: Loaded | undefined;
    let media: Awaited<ReturnType<typeof openVoice>> | undefined;
    let delegatedThinking = false;
    let realtimeThinking = false;
    const thinking = () =>
      seat.thinking?.(delegatedThinking || realtimeThinking);
    let off = () => {};
    let closing: Promise<void> | undefined;
    const close = (rejected?: { typed: Active; drained: Promise<void> }) => {
      if (closing) return closing;
      signal.removeEventListener("abort", onAbort);
      abort.abort();
      off();
      // Stop media, await the surviving typed turn, then unsubscribe.
      // New text waits on closing, installed as lane.tail below.
      const tail = lane.tail;
      const opened = media;
      // Text already queued also waits for this close on rejected speech,
      // so the close can wait only for the typed turn that preceded it.
      const drained = rejected
        ? Promise.all([rejected.typed.released, rejected.drained])
        : tail.catch(() => {});
      closing = (async () => {
        await Promise.all([opened?.close(), drained]);
        if (media !== opened) await media?.close();
        if (loaded) {
          await releaseThread(server.rpc, loaded.threadId).catch(() => {});
          await loaded.bridge?.close();
        }
        delete lane.voice;
        if (
          !lane.active &&
          !lane.queued.length &&
          entry.lanes.get(key) === lane
        )
          entry.lanes.delete(key);
      })();
      if (rejected && lane.voice) {
        lane.voice.rejectedSpeechClosing = closing;
        lane.tail = Promise.all([tail.catch(() => {}), closing]).then(() => {});
        void lane.tail.catch((error) =>
          console.error("Codex could not retire the Huddle seat", error),
        );
      } else {
        lane.tail = closing;
      }
      return closing;
    };
    const onAbort = () => {
      void close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const opening = lane.tail
      .catch(() => {})
      .then(async () => {
        if (finishPreemption) await finishPreemption();
        signal.throwIfAborted();
        await entry.after;
        signal.throwIfAborted();
        const rpc = await server.opening;
        const voice = settings.voice;
        if (voice) {
          signal.throwIfAborted();
          const voices = await readUntilAborted(
            listVoices(rpc).catch(() => undefined),
            signal,
          );
          if (!voices)
            throw new Error(
              seat.synced?.voice
                ? unverifiedSynced("voice", voice, "this Codex")
                : `Couldn't check the selected Codex voice "${voice}". Try again, or change it in Settings.`,
            );
          if (!voices.includes(voice))
            throw new Error(
              seat.synced?.voice
                ? unsupportedSynced("voice", voice, "this Codex")
                : `The selected Codex voice "${voice}" is unavailable. Choose an available voice in Settings.`,
            );
        }
        const memory = await this.core(agent.key, signal);
        const policy = () =>
          settings.scope === "community"
            ? [NO_PROJECT.section, turnNote(agent, channelId, undefined, true)]
                .filter(Boolean)
                .join("\n\n")
            : "";
        const voiceInstructions = (updates?: string | null) =>
          `${contextText(agent, settings, request.team, memory, this.repositories(reads.scope), updates)}\nFor each spoken request, start with the room's source policy below. A typed steer's source policy applies only to work on that request in the current native turn. The next spoken request starts with the room's policy again.\n${policy()}\nVoice work acts for owner ${agent.owner}. Buzz tools default to room ${channelId} at top level. This is the room's existing conversation. A turn that starts with <realtime_delegation> is a spoken request: the voice model speaks only your final answer, so put the result there in a few plain spoken sentences, not in a send. When a typed request steers a spoken turn, decide what to say in the room and what to send to that request’s chat. Address any chat reply to the typed request explicitly. When you delegate, say only a short acknowledgement, then wait: never state a fact the delegated work has not returned yet.`;
        loaded = await this.loadThread(
          request,
          entry,
          key,
          signal,
          server,
          rpc,
          voiceInstructions(),
        );
        // Realtime start has a size limit and adds its instructions as a
        // later developer message, so they leave the section updates to the
        // injected message, which the thread keeps.
        const instructions = voiceInstructions(null);
        // A resumed thread keeps its first developer message, not resume's.
        if (!loaded.fresh)
          await rpc.request("thread/inject_items", {
            threadId: loaded.threadId,
            items: [
              {
                type: "message",
                role: "developer",
                content: [
                  {
                    type: "input_text",
                    text: voiceInstructions(loaded.updates),
                  },
                ],
              },
            ],
          });
        signal.throwIfAborted();
        const sections = this.showSections(agent.key, entry, key, loaded);
        const threadId = loaded.threadId;
        lane.voice = {
          loaded,
          signal,
          end(error) {
            this.ending = close();
            void this.ending.catch((failure) =>
              console.error("Codex could not close the Huddle seat", failure),
            );
            seat.ended(error);
          },
          restore: async () => {
            if (settings.scope !== "community") return;
            entry.project.resolve(channelId, NO_PROJECT);
            try {
              await rpc.request("thread/inject_items", {
                threadId,
                items: [
                  {
                    type: "message",
                    role: "developer",
                    content: [
                      {
                        type: "input_text",
                        text: `For the next spoken request in this room, replace the previous source policy:\n${policy()}`,
                      },
                    ],
                  },
                ],
              });
              signal.throwIfAborted();
            } catch (error) {
              if (!signal.aborted) {
                void close();
                seat.ended(new Error(message(error)));
              }
              throw error;
            }
          },
        };
        off = rpc.onMessage(({ method, params }) => {
          const p = params as
            | {
                threadId?: string;
                turn?: { id: string };
                role?: string;
                text?: string;
              }
            | undefined;
          if (signal.aborted || p?.threadId !== threadId) return;
          if (method === "turn/started" || method === "turn/completed") {
            delegatedThinking = method === "turn/started";
            thinking();
          }
          const active = lane.active;
          // Codex can send completion and the next start in one stdout read.
          // Submit the reset before handling the next start, even if the
          // previous steer has yet to settle on the JavaScript side.
          if (
            method === "turn/completed" &&
            active?.steeredVoice &&
            active.turnId === p.turn?.id &&
            lane.voice
          )
            active.restoringVoicePolicy ??= lane.voice
              .restore()
              .catch(() => {});
          if (
            method === "turn/started" &&
            p.turn &&
            settings.scope === "community" &&
            active &&
            (active.finished || !active.threadId) &&
            !active.adoptedVoice
          ) {
            const drained = this.drainRejectedSpeech(rpc, threadId, p.turn.id);
            active.rejectedSpeech = drained;
            void close({ typed: active, drained });
            seat.ended(
              new Error(
                active.finished
                  ? "Room instructions are still being restored. Rejoin the Huddle and repeat your request."
                  : "The shared session is preparing another turn. Rejoin the Huddle and repeat your request.",
              ),
            );
            return;
          }
          if (
            method === "turn/started" &&
            p.turn &&
            (!lane.active || lane.active.finished)
          ) {
            // execute installs the normal Request synchronously, before the next RPC tool call.
            const previous = lane.tail;
            const delegated = this.execute(
              { ...request, adopted: p.turn.id },
              key,
              lane,
              entry,
            );
            lane.tail = Promise.all([previous, delegated]).then(() => {});
          }
          if (
            method === "thread/realtime/transcript/done" &&
            p.text?.trim() &&
            ["user", "assistant"].includes(p.role ?? "")
          ) {
            void seat
              .transcript(p.role === "user" ? "owner" : "agent", p.text)
              .catch((error) => {
                if (!signal.aborted) seat.ended(new Error(message(error)));
              });
          }
        });
        media = await openVoice(
          rpc,
          threadId,
          signal,
          seat.output,
          (error) => {
            void close();
            seat.ended(error);
          },
          instructions,
          (active) => {
            realtimeThinking = active;
            thinking();
          },
          settings.voice,
        );
        signal.throwIfAborted();
        if (settings.scope === "community")
          entry.project.resolve(channelId, NO_PROJECT);
        this.save(request, entry, key, {
          threadId,
          workspace: loaded.workspace,
          at: Date.now(),
          ...(loaded.tools ? { tools: loaded.tools } : {}),
          ...(loaded.binding ? { gateway: loaded.binding } : {}),
          ...(agent.protection
            ? { protection: agent.protection.stateKey }
            : {}),
          ...(sections ? { sections } : {}),
        });
        return { input: media.input, close };
      });
    // Reserve startup in the ordinary lane; later text work waits for it.
    lane.tail = opening.then(
      () => {},
      () => {},
    );
    try {
      return await opening;
    } catch (error) {
      await close();
      throw error;
    } finally {
      delete lane.voiceOpening;
    }
  }
}
