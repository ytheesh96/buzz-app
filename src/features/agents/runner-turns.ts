// AgentRunners methods: turns. A layer of the class in runner.ts.
import type { Agent, TurnPlace } from "./types";
import { channelOf, requireCustody, rootInChannel } from "./runner-handle";
import type { WorkOutcome } from "./local-activity";
import type { MentionPlacement } from "./mention-placement";
import { threadReference } from "../relay/thread-reference";
import type { RelayEvent } from "../relay/events";
import { type ConversationWake, wakeLands } from "../agent-harness/plugin-wake";
import type { Membership } from "./native";
import { pulseTyping } from "./typing";
import type { InterruptedMention, InterruptedTurns } from "./interrupted";
import { turnContextFor } from "./gateway/turn";
import type { Job, Runner } from "./runner-types";
import { message } from "./runner-helpers";
import { AgentRunnersResume } from "./runner-resume";

export abstract class AgentRunnersTurns extends AgentRunnersResume {
  /** Counts a run as working until it and everything it handed to
   * `workingUntil` have settled, however long that takes. A
   * mention run is shown typing in its thread meanwhile, from its first
   * `workingUntil`: a runtime that ignores the mention never shows it. Its
   * activity stays on this device. */
  protected working(
    runner: Runner,
    { trigger, channelId, nativePlacement, work }: Job,
    agent: Agent,
  ) {
    work?.started();
    // A plugin wake types where it posts: its thread, a Solo chat, or the
    // channel explicitly addressed by a subscription, never its own id.
    const wake =
      trigger.type === "plugin" || trigger.type === "attention"
        ? trigger
        : undefined;
    const event =
      trigger.type === "mention"
        ? trigger.event
        : wake && { id: wake.root ?? wake.id, tags: [["h", wake.channel]] };
    const channel =
      event && (channelId ?? event.tags.find((tag) => tag[0] === "h")?.[1]);
    // Saved while it works, so a reload that stops it gives it again. A
    // plugin's wake has no event to read again.
    const resumable =
      trigger.type === "mention" && runner.type?.resumes
        ? trigger.event.id
        : undefined;
    let savedNative: Promise<void> | undefined;
    let typing: (() => void) | undefined;
    // The turn's place, once the run has worked it out.
    let place: TurnPlace | undefined;
    // What a plugin gave it, saved with it so it resumes with them.
    let given: InterruptedMention | undefined;
    const entry = (native: boolean): InterruptedTurns[string] =>
      given
        ? {
            channel: channel ?? "",
            ...(native ? {} : { placement: "pending" as const }),
            mention: given,
          }
        : native
          ? (channel ?? "")
          : { channel: channel ?? "", placement: "pending" };
    if (resumable) this.mark(runner.key, resumable, entry(!!nativePlacement));
    const beginTyping = () => {
      if (typing || !event || !channel) return;
      // Where the turn lives, when the run decided it; otherwise read the
      // same way the harness does.
      const at = place;
      const placed =
        at &&
        "root" in at &&
        at.root !== (threadReference(event)?.rootId ?? event.id)
          ? { id: at.root, tags: [["h", at.channel]] }
          : event;
      typing = pulseTyping(
        // Straight to custody, so pulses stay out of what it wrote.
        async (pulse) => this.require().publish(runner.member, pulse),
        at
          ? Promise.resolve("topLevel" in at)
          : this.host
              .soloChat(agent, channel, runner.controller.signal)
              .then((flat) => {
                if (wake && !wakeLands(wake, flat))
                  throw new Error("The wake has no conversation here");
                return flat || wake?.topLevel === true;
              }),
        placed,
        at?.channel ?? channel,
        runner.typing,
      );
    };
    let holds = 1;
    let outcome: WorkOutcome = { ok: true };
    const lifetime = runner.controller.signal;
    let stopped!: () => void;
    const settled = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    runner.working++;
    this.noteWorking();
    const stop = () => {
      if (holds < 0) return;
      holds = -1;
      stopped();
      lifetime.removeEventListener("abort", abort);
      runner.working--;
      this.noteWorking();
      typing?.();
      if (resumable) this.unmark(runner.key, [resumable]);
    };
    const abort = () => {
      work?.remove();
      stop();
    };
    lifetime.addEventListener("abort", abort, { once: true });
    const release = (result?: unknown) => {
      if (holds <= 0) return;
      if (
        result &&
        typeof result === "object" &&
        "ok" in result &&
        result.ok === false
      ) {
        outcome = {
          ok: false,
          error:
            "error" in result
              ? String(result.error)
              : "Could not finish this request",
        };
      } else if (
        result &&
        typeof result === "object" &&
        "stopped" in result &&
        result.stopped === true &&
        outcome.ok
      )
        outcome = { ok: true, stopped: true };
      if (--holds === 0) {
        work?.finish(outcome);
        stop();
        this.host.finished(agent.key);
      }
    };
    return {
      placed: (
        decided: TurnPlace | undefined,
        mention: InterruptedMention | undefined,
      ) => {
        place = decided;
        given = mention;
        if (mention && resumable && holds > 0)
          this.mark(
            runner.key,
            resumable,
            entry(!!nativePlacement || savedNative !== undefined),
          );
        // Its activity follows, as the typing does.
        if (decided && trigger.type === "mention")
          work?.placed("root" in decided ? decided.root : undefined);
      },
      pinNativePlacement: () => {
        if (holds <= 0 || !resumable || nativePlacement) return;
        savedNative ??= this.mark(runner.key, resumable, entry(true));
        return savedNative;
      },
      ok: () => outcome.ok && !outcome.stopped,
      /** Settles once the run and all it handed off have, or it is retired. */
      settled,
      hold(pending: PromiseLike<unknown>) {
        if (holds <= 0) return;
        holds++;
        beginTyping();
        Promise.resolve(pending).then(release, (error) =>
          release({ ok: false, error: message(error) }),
        );
      },
      release,
    };
  }

  private claimed(runner: Runner, held: boolean) {
    const before = this.runs(runner.key);
    runner.mayHold = held;
    runner.asked = true;
    this.heldChanged(runner, before);
    if (before !== this.runs(runner.key)) this.host.ownershipChanged?.();
    return held;
  }
  protected claim(runner: Runner) {
    return this.custodied(runner.member.pubkey, async () => {
      try {
        return this.claimed(
          runner,
          (await this.host.custody?.claim(runner.member.pubkey)) ?? false,
        );
      } catch (error) {
        this.claimed(runner, false);
        // Uncertain custody must not admit a stale protection policy.
        console.warn(
          `Agent ${this.host.agent(runner.key)?.name} was not claimed`,
          error,
        );
        return undefined;
      }
    });
  }
  /** Runs `step` once the agent's earlier claims and releases settle.
   * Custody holds the agent, which its runners in each community share, so
   * one never lets go while another's claim is answered but not yet known. */
  private custodied<T>(pubkey: string, step: () => Promise<T>): Promise<T> {
    const prior = this.custody.get(pubkey);
    const done = prior ? prior.then(step) : step();
    const settled = done.then(
      () => {},
      () => {},
    );
    this.custody.set(pubkey, settled);
    void settled.then(() => {
      if (this.custody.get(pubkey) === settled) this.custody.delete(pubkey);
    });
    return done;
  }
  /** The notice lists an agent's saved turns only while this copy holds it,
   * so a change in holding lists it again. */
  private heldChanged(runner: Runner, held: boolean) {
    if (this.left[runner.key] && this.runs(runner.key) !== held)
      this.host.interrupted.changed();
  }
  /** Claims exclusively for a provider migration. Unlike turn execution,
   * uncertainty is unsafe here because changing native type is destructive. */
  protected claimForRetype(runner: Runner) {
    return this.custodied(runner.member.pubkey, async () =>
      this.claimed(
        runner,
        (await this.host.custody?.claim(runner.member.pubkey)) ?? false,
      ),
    );
  }
  protected async release(runner: Runner) {
    if (!runner.mayHold) return;
    this.claimed(runner, false);
    const { pubkey } = runner.member;
    await this.custodied(pubkey, async () => {
      // It stays held while the agent runs here in another community.
      for (const other of this.runners.values())
        if (other.member.pubkey === pubkey && this.runs(other.key)) return;
      await this.host.custody
        ?.release(pubkey)
        .catch((error) =>
          console.warn(`Agent ${pubkey} was not released`, error),
        );
    });
  }

  /** A placer's thread as the agent can read it: the thread of a message
   * in the mention's channel, by that thread's root. Anything else keeps
   * the native place. */
  protected async placedIn(
    runner: Runner,
    channel: string,
    event: RelayEvent,
    placement: MentionPlacement | undefined,
  ): Promise<MentionPlacement | undefined> {
    if (!placement || !("root" in placement)) return placement;
    try {
      const [found] = (
        await this.require().query(runner.member, [
          {
            ids: [placement.root],
            kinds: [9, 40002],
            "#h": [channel],
            limit: 1,
          },
        ])
      ).filter(
        (root) =>
          root.id === placement.root &&
          [9, 40002].includes(root.kind) &&
          channelOf(root) === channel,
      );
      const root = (
        found &&
        (threadReference(found)?.rootId ?? found.id)
      )?.toLowerCase();
      return root && root !== event.id ? { root } : undefined;
    } catch (error) {
      console.warn("A placed mention's thread could not be read", error);
      return undefined;
    }
  }

  /** The gateway's context for this turn, in the conversation a plugin
   * placed the mention in when it did. */
  protected gatewayTurn(
    agent: Agent,
    job: Job,
    anchor: ConversationWake | undefined,
    placement?: MentionPlacement,
  ) {
    return turnContextFor(job.trigger, {
      channelId: job.channelId,
      wake: anchor,
      flat: (channelId) => this.host.flat(agent, channelId),
      ...(placement ? { placement } : {}),
    });
  }

  protected rootInChannel(member: Membership, channel: string, root: string) {
    return rootInChannel(this.host, member, channel, root);
  }

  private require() {
    return requireCustody(this.host);
  }
}
