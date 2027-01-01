// Orchestrator on a self-hosted agent's own tabs: the tasks it handed out, at
// the top of Activity, and the "Hand out tasks" switch in Settings.
//
// While a worker is live the list re-reads every few seconds (only while the
// window is visible, and not where buzz-host pushes the changes).

import { CaretDownIcon } from "../../shared/design-system/icons";
import { Accordion } from "../../shared/design-system/ui/Accordion";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import {
  createAbilityRow,
  useAbility,
} from "../self-hosted-agents/abilities.js";
import { runtimeTitle } from "../self-hosted-agents/config.js";
import { isTooOld, plainProblem } from "../self-hosted-agents/problems.js";
import {
  onVisibility,
  pushes,
  watchOrPoll,
  whileVisible,
} from "../self-hosted-agents/visible.js";
import {
  ago,
  createTaskPoller,
  finishedCounts,
  formatElapsed,
  isLive,
  orchestratorCalls,
  outcomeOf,
  taskElapsed,
  taskLine,
  workerChannelOf,
} from "./orchestrator.js";
import styles from "./tasks.module.css";

/** Finished tasks shown before "Show more". */
const FINISHED_SHOWN = 10;

/**
 * `openChat(task)` opens a worker's Solo chat in the app; `canOpenChat(task)`
 * says whether it can. `avatar()` returns the app's ProfileAvatar, if any.
 */
export function createTasks({ React, client, openChat, canOpenChat, avatar }) {
  const h = React.createElement;
  const AbilityRow = createAbilityRow({ React });

  function TaskRow({ task, now, busy, canRetry, rerun, onStop, onRetry }) {
    const [open, setOpen] = React.useState(false);
    const id = React.useId();
    const name = task.label || "Task";
    const live = isLive(task);
    const outcome = live ? undefined : outcomeOf(task);
    const Avatar = avatar?.();
    const act = (label, action, run) =>
      h(
        Button,
        {
          size: "sm",
          variant: "outline",
          loading: busy === `${action}:${task.taskId}`,
          disabled: Boolean(busy) && busy !== `${action}:${task.taskId}`,
          "aria-label": `${label}: ${name}`,
          onClick: run,
        },
        label,
      );
    const failed = outcome === "failed";
    return h(
      "div",
      { className: styles.row, "data-buzz-orch-task": task.taskId },
      h(
        "span",
        { className: styles.avatar, "aria-hidden": "true" },
        Avatar &&
          task.workerPubkey &&
          h(Avatar, {
            pubkey: task.workerPubkey,
            name: task.workerName || "",
            agent: true,
            size: "small",
          }),
      ),
      h(
        "button",
        {
          type: "button",
          className: styles.summary,
          "aria-expanded": open,
          "aria-controls": open ? id : undefined,
          onClick: () => setOpen(!open),
        },
        h(
          "span",
          { className: `${styles.title} text-body-sm` },
          name,
          h(CaretDownIcon, {
            size: 12,
            className: styles.more,
            "aria-hidden": "true",
          }),
        ),
        h(
          "span",
          {
            className: `${styles.line} text-caption ${failed ? "text-danger" : "text-subtle"}`,
          },
          failed && h("span", { className: "sr-only" }, "Failed: "),
          taskLine(task, now),
        ),
      ),
      live
        ? act("Stop", "stop", onStop)
        : failed && canRetry && !rerun
          ? act("Try again", "retry", onRetry)
          : h(
              "span",
              { className: `${styles.when} text-caption text-subtle` },
              ago(task.endedAt || task.createdAt, now),
            ),
      open && h(TaskDetails, { id, task, now, act, canRetry, rerun, onRetry }),
    );
  }

  function TaskDetails({ id, task, now, act, canRetry, rerun, onRetry }) {
    const live = isLive(task);
    const result = live ? "" : String(task.result?.text ?? "").trim();
    const app = [
      task.runtime && runtimeTitle(task.runtime),
      task.model,
      task.host?.name && `on ${task.host.name}`,
    ]
      .filter(Boolean)
      .join(" · ");
    const facts = [
      ["Agent", task.workerName],
      ["App", app],
      ["Handed out", ago(task.createdAt || task.startedAt, now)],
      task.status !== "queued" && [
        live ? "Running for" : "Took",
        formatElapsed(taskElapsed(task, now)),
        styles.time,
      ],
    ].filter((fact) => fact?.[1]);
    const canOpen = workerChannelOf(task) && canOpenChat?.(task);
    return h(
      "div",
      { id, className: styles.details },
      h(
        "dl",
        { className: `${styles.facts} text-caption` },
        ...facts.flatMap(([term, value, className]) => [
          h("dt", { key: term, className: "text-subtle" }, term),
          h("dd", { key: `${term}-value`, className }, value),
        ]),
      ),
      result &&
        h(
          "p",
          {
            className: `${styles.result} text-body-sm`,
            // Long results scroll, by keyboard too.
            tabIndex: 0,
            role: "group",
            "aria-label": task.resultTruncated ? "Result (start)" : "Result",
          },
          result,
          task.resultTruncated && "…",
        ),
      h(
        "div",
        { className: styles.actions },
        canOpen &&
          h(
            Button,
            {
              size: "sm",
              "aria-label": `Open chat: ${task.label || "Task"}`,
              onClick: () => openChat(task),
            },
            "Open chat",
          ),
        !live &&
          canRetry &&
          // A failed one has Try again in its row, until it was run again.
          (rerun || outcomeOf(task) !== "failed") &&
          act("Run again", "retry", onRetry),
      ),
    );
  }

  /** The agent's tasks from its machine, kept current while shown. */
  function useTasks(pubkey) {
    const [state, setState] = React.useState({ info: undefined, error: "" });
    const [now, setNow] = React.useState(() => Date.now());
    const calls = React.useMemo(
      () => orchestratorCalls(client, pubkey),
      [pubkey],
    );
    const poller = React.useRef(null);
    React.useEffect(() => {
      setState({ info: undefined, error: "" });
      const p = createTaskPoller({
        load: calls.tasks,
        onData: (info) => {
          setState({ info, error: "" });
          setNow(Date.now());
        },
        onError: (e) =>
          setState((last) => ({ ...last, error: String(e?.message ?? e) })),
        isPushed: () => pushes(client, { pubkey }),
      });
      poller.current = p;
      void p.refresh();
      const stopWatching = onVisibility(() => p.visibilityChanged());
      // Task changes buzz-host pushes; without push, the poller's live poll.
      const stopPush = watchOrPoll(client, {
        topics: ["orchestrator"],
        pubkey,
        refresh: () => void p.refresh(),
        everyMs: Number.POSITIVE_INFINITY,
      });
      return () => {
        stopPush();
        stopWatching();
        p.stop();
        if (poller.current === p) poller.current = null;
      };
    }, [calls, pubkey]);
    const live = (state.info?.tasks ?? []).some(isLive);
    // Running times count up between reads, while something is live and on screen.
    React.useEffect(() => {
      if (!live) return undefined;
      return whileVisible(() => setNow(Date.now()), 1000);
    }, [live]);
    return {
      ...state,
      now,
      calls,
      refresh: React.useCallback(() => poller.current?.refresh(), []),
    };
  }

  /** On Activity: nothing at all while the agent has handed out nothing. */
  function TasksRow({ agent }) {
    const { info, error, now, calls, refresh } = useTasks(agent.pubkey);
    const [busy, setBusy] = React.useState("");
    const [problem, setProblem] = React.useState("");
    const [note, setNote] = React.useState("");
    const [confirming, setConfirming] = React.useState(false);
    const [folded, setFolded] = React.useState([]);
    const [showAll, setShowAll] = React.useState(false);
    const [retried, setRetried] = React.useState([]);
    const acting = React.useRef(false);
    const heading = React.useRef(null);

    const tasks = info?.tasks ?? [];
    // Waiting tasks after running ones, each newest first as they come.
    const live = tasks
      .filter(isLive)
      .sort((a, b) => (a.status === "queued") - (b.status === "queued"));
    const finished = tasks.filter((task) => !isLive(task));
    // The question goes with the last live task, so it can't come back by
    // itself when another one starts.
    const anyLive = live.length > 0;
    React.useEffect(() => {
      if (!anyLive) setConfirming(false);
    }, [anyLive]);
    // Run again from here, or a newer task has the same name and worker
    // (buzz-host doesn't say which task a run repeats).
    const wasRerun = (task) =>
      retried.includes(task.taskId) ||
      tasks.some(
        (other) =>
          task.label &&
          other.label === task.label &&
          other.workerPubkey === task.workerPubkey &&
          (other.createdAt || 0) > (task.createdAt || 0),
      );
    const act = async (label, done, run) => {
      // A second click can come before the buttons are drawn as busy.
      if (acting.current) return;
      acting.current = true;
      setBusy(label);
      setProblem("");
      setNote("");
      try {
        await run();
        await refresh();
        setNote(done);
      } catch (e) {
        setProblem(plainProblem(e));
        // Stop all may have stopped some of them.
        void refresh();
      } finally {
        acting.current = false;
        setBusy("");
        // The button pressed may have gone with its row.
        requestAnimationFrame(() => {
          if (document.activeElement === document.body)
            heading.current?.focus();
        });
      }
    };
    const stopAll = () =>
      act("all", "All tasks stopped.", () => calls.stopAll(tasks));

    if (!info) {
      // An older buzz-host has no tasks to show.
      if (!error || isTooOld(error)) return null;
      return h(
        SettingsGroup,
        null,
        h(PreferenceRow, {
          title: "Can’t show the tasks it handed out",
          subtitle: plainProblem(error),
          trailing: h(
            Button,
            {
              size: "sm",
              "aria-label": "Retry reading tasks",
              onClick: () => void refresh(),
            },
            "Retry",
          ),
        }),
      );
    }
    if (!tasks.length) return null;

    const row = (task) =>
      h(TaskRow, {
        key: task.taskId,
        task,
        now,
        busy,
        // It runs as a new task, so the switch has to be on.
        canRetry: info.enabled === true,
        rerun: wasRerun(task),
        onStop: () =>
          void act(
            `stop:${task.taskId}`,
            `Stopped ${task.label || "the task"}.`,
            () => calls.cancel(task.taskId),
          ),
        onRetry: () =>
          void act(
            `retry:${task.taskId}`,
            `Started ${task.label || "the task"} again.`,
            async () => {
              await calls.retry(task.taskId);
              setRetried((ids) => [...ids, task.taskId]);
            },
          ),
      });
    const shown = showAll ? finished : finished.slice(0, FINISHED_SHOWN);
    const counts = finishedCounts(finished);
    return h(
      "section",
      { "aria-label": "Tasks it handed out" },
      h(InlineHeader, {
        title: "Tasks it handed out",
        level: 4,
        flush: true,
        ref: heading,
        tabIndex: -1,
        actions:
          live.length > 0
            ? h(
                Button,
                {
                  size: "sm",
                  variant: "ghost",
                  loading: busy === "all",
                  disabled: Boolean(busy) && busy !== "all",
                  // It ends every task at once, so it asks first.
                  onClick: () => setConfirming(true),
                },
                "Stop all",
              )
            : undefined,
      }),
      (problem || error) &&
        h(
          "p",
          { role: "alert", className: "m-0 mb-2 text-body-sm text-danger" },
          problem || plainProblem(error),
        ),
      h("p", { role: "status", className: "sr-only" }, note),
      h(
        SettingsGroup,
        null,
        ...live.map(row),
        finished.length > 0 &&
          h(Accordion, {
            key: "finished",
            variant: "settings",
            value: folded,
            onValueChange: setFolded,
            items: [
              {
                value: "finished",
                triggerLabel: `Finished tasks: ${counts.map(({ text }) => text).join(", ")}`,
                title: h(
                  "span",
                  { className: "text-body-sm" },
                  "Finished · ",
                  ...counts.flatMap(({ outcome, text }, i) => [
                    i > 0 && ", ",
                    outcome === "failed"
                      ? h(
                          "span",
                          { key: outcome, className: "text-danger" },
                          text,
                        )
                      : text,
                  ]),
                ),
                content: h(
                  "div",
                  { className: styles.finished },
                  ...shown.map(row),
                  finished.length > shown.length &&
                    h(
                      Button,
                      {
                        key: "more",
                        size: "sm",
                        variant: "ghost",
                        onClick: () => setShowAll(true),
                      },
                      `Show ${finished.length - shown.length} more`,
                    ),
                ),
              },
            ],
          }),
      ),
      confirming &&
        live.length > 0 &&
        h(AlertDialog, {
          title:
            live.length === 1 ? "Stop 1 task?" : `Stop ${live.length} tasks?`,
          description:
            "Running tasks stop where they are, and waiting ones won’t start. You can run each one again afterwards.",
          onClose: () => setConfirming(false),
          actions: h(
            React.Fragment,
            null,
            h(Button, { onClick: () => setConfirming(false) }, "Keep running"),
            h(
              Button,
              {
                variant: "destructive",
                onClick: () => {
                  setConfirming(false);
                  void stopAll();
                },
              },
              "Stop all",
            ),
          ),
        }),
    );
  }

  /** The switch, in Settings. */
  function HandOutRow({ agent, access, locked, lock }) {
    const calls = React.useMemo(
      () => orchestratorCalls(client, agent.pubkey),
      [agent.pubkey],
    );
    const ability = useAbility(React, {
      read: calls.tasks,
      write: calls.set,
      lock,
    });
    return h(AbilityRow, {
      label: "Hand out tasks",
      // buzz-host keeps a sandboxed agent's helpers to other sandboxed ones.
      description: access?.sandboxed
        ? "In your DM, it hands bigger work to a separate Solo chat and stays free to talk. Your other sandboxed agents can help. When off, all work stays in the DM."
        : "In your DM, it hands bigger work to a separate Solo chat and stays free to talk. Your other agents can help. When off, all work stays in the DM.",
      checked: ability.info && ability.info.enabled === true,
      unavailable:
        access?.guest &&
        !access.sandboxed &&
        "On a machine shared with you, only agents in the Docker sandbox can do this.",
      error: ability.error,
      busy: ability.busy,
      disabled: locked,
      agentName: agent.name || "the agent",
      onRetry: () => void ability.refresh(),
      onChange: (enabled) => void ability.change(enabled),
    });
  }

  return { TasksRow, HandOutRow };
}
