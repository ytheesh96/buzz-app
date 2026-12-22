// Viewport: the agent desktop popup, live preview, and takeover controls for self-hosted agents.
//
// Uses the `buzzHostClient` service provided by Self-hosted Agents; never
// constructs or closes a client. While Self-hosted Agents is disabled this
// plugin stays loaded but contributes nothing.

import { withBuzzHostClient } from "../self-hosted-agents/service.js";
import { createBuzzPrimitives, ui } from "../self-hosted-agents/ui.js";
import {
  VIEWPORT_PAGE_ID,
  createDesktop,
  parseViewportRoute,
  previewKeys,
  validateViewportRoute,
} from "./desktop.js";

export {
  VIEWPORT_PAGE_ID,
  parseViewportRoute,
  previewKeys,
  validateViewportRoute,
};

export const inject = [
  "react",
  "agents",
  "conversation",
  "pages",
  "navigation",
];

export function apply(ctx) {
  const React = ctx.react;
  const uiKit = ui(React);
  const { Icon } = createBuzzPrimitives(React);

  withBuzzHostClient(ctx, (scope, client) => {
    const {
      DesktopActivityRow,
      DesktopSettingsRows,
      DesktopPreview,
      DesktopPopupHost,
      DesktopStatusDot,
      ForwardPage,
      hasDesktop,
      openDesktop,
      subscribeDesktopAgents,
      setOverlayHost,
    } = createDesktop({
      React,
      client,
      // Viewer cleanup effects belong to this scope, so they run when the service goes away.
      ctx: scope,
      uiKit,
      Icon,
    });

    // One popup host for the whole app. App overlays are for bundled plugins;
    // elsewhere the component that opens the popup draws it.
    let overlay = false;
    try {
      scope.pages.registerOverlay({
        id: "desktop-popup",
        component: DesktopPopupHost,
      });
      setOverlayHost();
      overlay = true;
    } catch {}

    // Old links to the removed Viewport page open the popup for their agent.
    // Apps without hidden pages ignore `hidden` and list it in search only.
    try {
      scope.pages.register({
        id: VIEWPORT_PAGE_ID,
        title: "Agent desktop",
        hidden: true,
        route: { version: 1, validate: validateViewportRoute },
        component: ForwardPage,
      });
    } catch {}

    // "Open desktop" in agent cards' … menu, for agents with a desktop. Only
    // with the app overlay: a menu row has nowhere else to draw the popup.
    if (overlay && typeof scope.agents.registerAction === "function") {
      scope.agents.registerAction({
        id: "open-desktop",
        label: "Open desktop",
        appliesTo: hasDesktop,
        subscribe: subscribeDesktopAgents,
        run: (agent) => openDesktop(agent.pubkey),
      });
    }
    // A dot on agent cards while the agent's desktop is running.
    if (typeof scope.agents.registerCardStatus === "function") {
      scope.agents.registerCardStatus({
        id: "desktop-live",
        component: DesktopStatusDot,
      });
    }

    // On the agent's own tabs: Open while the desktop is on (Activity), and
    // its switch, Open and Stop (Settings).
    const addRow = (slot, order, component) =>
      scope.effect?.(() =>
        client.panelRows?.add(slot, { id: "desktop", order, component }),
      );
    addRow("activity", 10, DesktopActivityRow);
    addRow("settings", 20, DesktopSettingsRows);

    // In-chat desktop preview accessory; clicking it opens the popup.
    scope.conversation.registerAccessory({
      id: "desktop-preview",
      title: "Agent desktop preview",
      placement: "response",
      order: 10,
      component: DesktopPreview,
    });
  });
}
