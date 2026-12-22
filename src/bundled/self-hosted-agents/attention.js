// Attention tab for self-hosted agents: what will wake the agent up. First the
// reminders it set for itself (its own Claude timers, waiting.js), then what it
// is watching for, then recent check-ins. The switch is in Settings
// (abilities.js).
//
// buzz-host runs Buzz's Attention for the agent and keeps its record in Buzz's
// format. Buzz's Attention plugin (bundled `buzz.watching`) provides its tab
// as `attentionTab`; this module gives it the agent's record
// (`attention.view`) and applies its edits (`attention.change`). Without that
// provider (Attention turned off) self-hosted agents show no Attention tab;
// their watches and timers still run on the server.

import { BellIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import styles from "./attention.module.css";
import { plainProblem } from "./problems.js";
import { watchOrPoll, whileVisible } from "./visible.js";
import { createWaiting } from "./waiting.js";

export const relative = (at) => {
  if (!at) return "";
  const secs = Math.round(Date.now() / 1000 - at);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return new Date(at * 1000).toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
};

export const WAKE_OUTCOME = {
  ok: "done",
  error: "failed",
  cancelled: "stopped",
  timeout: "timed out",
  lost: "lost",
  dropped: "dropped (busy)",
};

/** Buzz's Attention tab factory, when this Buzz offers one. */
export function attentionTabFactory(ctx) {
  try {
    const provided = ctx.reflect?.get?.("attentionTab");
    return provided?.version === 1 ? provided : undefined;
  } catch {
    return undefined;
  }
}

export function createAttention({ React, client, ctx, Icon }) {
  const h = React.createElement;
  const { Reminders, useReminders } = createWaiting({ React, client, ctx });

  function AttentionTab(props) {
    const factory = attentionTabFactory(ctx);
    return factory ? h(NativeAttention, { ...props, factory }) : null;
  }

  /** buzz-host's view of one agent's Attention, as the source Buzz's tab
   * reads: snapshot (the agent in `running`, with its attention fields),
   * subscribe (polls while shown) and save (Buzz's AgentChange edits). */
  function hostedAttention(pubkey) {
    let view;
    let agent;
    let error = "";
    let snapshot = Object.freeze({
      status: "loading",
      classifier: "unavailable",
      running: [],
      agents: [],
    });
    let state = Object.freeze({ view, error });
    const listeners = new Set();
    let stopPolling;
    let shownAs = "";
    const emit = () => {
      for (const listener of [...listeners]) listener();
    };
    const build = () => {
      state = Object.freeze({ view, error });
      if (!view || !agent) return;
      const r = view.record;
      const shown = Object.freeze({
        ...agent,
        attention: r.attention,
        skipped: r.skipped ?? {},
        timers: r.timers ?? {},
        ...(r.attentionHistory ? { attentionHistory: r.attentionHistory } : {}),
        ...(r.sourceRuns ? { sourceRuns: r.sourceRuns } : {}),
      });
      // buzz-host runs no message filters yet (Buzz then says so above them).
      snapshot = Object.freeze({
        status: "ready",
        classifier: "unavailable",
        running: [shown],
        agents: [shown],
      });
    };
    const changed = () => {
      shownAs = "";
      build();
      emit();
    };
    // After a read: redraw for news, or for "3m ago" to move on.
    const changedSince = () => {
      const now = JSON.stringify([
        view,
        error,
        Math.floor(Date.now() / 60_000),
      ]);
      if (now === shownAs) return;
      changed();
      shownAs = now;
    };
    const refresh = async () => {
      try {
        view = await client.call(
          "attention.view",
          { pubkey },
          { timeoutMs: 30000 },
        );
        error = "";
      } catch (e) {
        error = String(e.message ?? e);
      }
      changedSince();
    };
    const subscribe = (listener) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        void refresh();
        // Re-read when buzz-host says this agent's Attention changed (a
        // poll at most once a minute on a buzz-host that doesn't push);
        // redraw each minute so "3m ago" moves on between changes.
        const stopWatch = watchOrPoll(client, {
          topics: ["attention"],
          pubkey,
          refresh,
          everyMs: 10000,
        });
        const stopClock = whileVisible(changedSince, 60_000);
        stopPolling = () => {
          stopWatch();
          stopClock();
        };
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stopPolling();
      };
    };
    return {
      source: {
        snapshot: () => snapshot,
        subscribe,
        async save(_key, change) {
          view = await client.call(
            "attention.change",
            { pubkey, change },
            { timeoutMs: 60000 },
          );
          changed();
        },
      },
      refresh,
      state: () => state,
      subscribe,
      setAgent(next) {
        if (next === agent) return;
        agent = next;
        changed();
      },
    };
  }

  function NativeAttention({ agent, factory }) {
    const pubkey = agent.pubkey;
    const name = agent.name || "This agent";
    const store = React.useMemo(() => hostedAttention(pubkey), [pubkey]);
    const Tab = React.useMemo(
      () => factory.create(store.source, { setting: false }),
      [factory, store],
    );
    React.useEffect(() => store.setAgent(agent), [store, agent]);
    const { view, error } = React.useSyncExternalStore(
      store.subscribe,
      store.state,
      store.state,
    );
    const reminders = useReminders(pubkey);
    const watching =
      !!view &&
      (Object.keys(view.record.attention ?? {}).length > 0 ||
        Object.keys(view.record.skipped ?? {}).length > 0);
    // Deleting the last Interest takes its section away with the focus in it
    // (or in its dialog): keep the keyboard in the panel.
    const panel = React.useRef(null);
    const used = React.useRef(false);
    React.useEffect(() => {
      if (watching || !used.current) return undefined;
      const frame = requestAnimationFrame(() => {
        if (document.activeElement === document.body) panel.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }, [watching]);
    // Read once, so nothing jumps when the reminders arrive above the rest.
    if (!view || !reminders.settled)
      return error
        ? h(
            "div",
            { className: "grid justify-items-start gap-3" },
            h(
              "p",
              { role: "alert", className: "m-0 text-body-sm text-danger" },
              plainProblem(error),
            ),
            h(
              Button,
              { size: "sm", onClick: () => void store.refresh() },
              "Retry",
            ),
          )
        : h(
            "p",
            { role: "status", className: "m-0 text-body-sm text-secondary" },
            "Loading from the agent’s machine…",
          );
    const { history, enabled } = view;
    const nothing = !watching && !reminders.shown;
    return h(
      "div",
      {
        ref: panel,
        className: styles.attention,
        role: "group",
        "aria-label": "Attention",
        tabIndex: -1,
        onFocus: () => {
          used.current = true;
        },
      },
      error &&
        h(
          "p",
          { role: "alert", className: "m-0 text-body-sm text-danger" },
          `${plainProblem(error)} This is what it last showed.`,
        ),
      h(Reminders, { reminders }),
      watching &&
        h(
          "section",
          { "aria-label": "Watching for" },
          h(InlineHeader, {
            title: "Watching for",
            flush: true,
            subtitle: enabled
              ? undefined
              : `Off: none of this wakes ${name}. Turn on Watch and check in under Settings.`,
          }),
          h(Tab, { agent: { key: agent.key } }),
        ),
      nothing &&
        // Buzz's own empty screen, with things to ask for; asking does
        // nothing while it is off.
        (enabled
          ? h(Tab, { agent: { key: agent.key } })
          : h(EmptyState, {
              icon: h(BellIcon, { size: 24 }),
              title: "Attention is off",
              description: `${name} can’t watch for messages or check in on a schedule. Turn on Watch and check in under Settings.`,
            })),
      history.length > 0 && h(RecentCheckIns, { history }),
    );
  }

  function RecentCheckIns({ history }) {
    return h(
      "section",
      {
        "data-buzz-ui": "",
        className: "attention-page",
        "aria-label": "Recent check-ins",
      },
      h(
        "details",
        { className: "attention-watch-activity" },
        h(
          "summary",
          { className: "attention-disclosure text-body-sm text-subtle" },
          h(
            "span",
            { className: "attention-disclosure-icon" },
            h(Icon, { name: "clock" }),
          ),
          "Recent check-ins",
          h(
            "span",
            { className: "attention-detail-preview" },
            `${history.length}`,
          ),
          h(Icon, { name: "caret" }),
        ),
        h(
          "ol",
          { className: "attention-timeline" },
          ...history.slice(0, 30).map((wake, i) =>
            h(
              "li",
              { key: wake.id ?? i, className: "attention-timeline-event" },
              h(
                "div",
                { className: "attention-activity-row" },
                h(Icon, { name: wake.type === "timer" ? "clock" : "chat" }),
                h(
                  "span",
                  {
                    className:
                      "attention-activity-summary text-body-sm text-secondary",
                  },
                  `${wake.type === "timer" ? "Scheduled check-in" : wake.type === "catch-up" ? `Missed check-ins (${wake.count})` : "Watch"} ${String(wake.slug).replace(/^watch\//, "")} · ${wake.outcome ? (WAKE_OUTCOME[wake.outcome] ?? wake.outcome) : "running…"}${wake.text ? ` · ${wake.text}` : ""}`,
                ),
                h(
                  "span",
                  {
                    className:
                      "attention-activity-time text-caption text-subtle",
                  },
                  relative(wake.at),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  return {
    AttentionTab,
    available: () => !!attentionTabFactory(ctx),
    hostedAttention,
  };
}
