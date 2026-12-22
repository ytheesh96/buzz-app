// Orchestrator: the tasks a self-hosted agent handed to other agents, at the
// top of its Activity tab, and the switch for it in "What <agent> can do" on
// its Settings tab (off until you turn it on for that agent); plus delegation
// lines in each chat's timeline ("Giraffe started Po on …", "Po finished …"),
// mirrored in each worker's Solo chat ("Giraffe delegated … from <chat>").
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { withBuzzHostClient } from "../self-hosted-agents/service.js";
import {
  ORCH_LIVE_STATUSES,
  chatTarget,
  workerChatTarget,
} from "./orchestrator.js";
import { createTasks } from "./tasks.js";
import { createDelegationLines } from "./timeline.js";

export { ORCH_LIVE_STATUSES };

export const inject = ["react", "agents", "navigation"];

export function apply(ctx) {
  const React = ctx.react;
  const avatar = () => {
    try {
      return ctx.reflect?.get?.("agentUi")?.ProfileAvatar;
    } catch {
      return undefined;
    }
  };

  // Open a worker's Solo chat through the app's navigation service, in the
  // viewer's current community (read from the relay service at click time).
  const relaySnapshot = () => {
    try {
      return ctx.reflect?.get?.("relay")?.snapshot?.();
    } catch {
      return undefined;
    }
  };
  const canOpenChat = (task) =>
    typeof ctx.navigation?.open === "function" &&
    workerChatTarget(task, relaySnapshot()) !== null;
  const navigate = (target) => {
    if (!target || typeof ctx.navigation?.open !== "function") return false;
    void Promise.resolve(ctx.navigation.open(target)).catch(() => {});
    return true;
  };
  const openChat = (task) => navigate(workerChatTarget(task, relaySnapshot()));
  // The chat that delegated a task (from its worker's chat).
  const canOpenParentChat = (task) =>
    typeof ctx.navigation?.open === "function" &&
    chatTarget(task?.channelId, relaySnapshot()) !== null;
  const openParentChat = (task) =>
    navigate(chatTarget(task?.channelId, relaySnapshot()));

  withBuzzHostClient(ctx, (scope, client) => {
    const { TasksRow, HandOutRow } = createTasks({
      React,
      client,
      openChat,
      canOpenChat,
      avatar,
    });
    const addRow = (slot, order, component) =>
      scope.effect?.(() =>
        client.panelRows?.add(slot, { id: "tasks", order, component }),
      );
    addRow("activity", 20, TasksRow);
    addRow("settings", 10, HandOutRow);

    // Delegation lines in chat timelines. `conversation` is optional so the
    // plugin still loads where it is absent, and hosts without timeline
    // items (registerTimelineItems) just don't get the lines.
    const registerLines = (s) => {
      if (typeof s.conversation?.registerTimelineItems !== "function") return;
      const lines = createDelegationLines({
        React,
        client,
        openChat,
        canOpenChat,
        openParentChat,
        canOpenParentChat,
        notice: () => s.conversation.ui?.TimelineNotice,
      });
      s.conversation.registerTimelineItems(lines.source);
      s.effect?.(() => () => lines.stopAll());
    };
    if (typeof scope.inject === "function")
      scope.inject(["conversation"], registerLines);
    else if (scope.conversation) registerLines(scope);
  });
}
