// One Claude: its windows and its Settings page. They belong to the
// Self-hosted Agents plugin, which is always on, so they are there while the
// original Claude plugin is off; `ClaudeCredentialsPage` is the same page in
// that plugin's own Settings card, whose key other places link to.
import type { Context } from "@deepseek-ai/cordis";
import { type ReactNode, useSyncExternalStore } from "react";
import type { Agents } from "../../features/agents/service";
import type { Navigation } from "../../features/navigation/controller";
import type { RelayData } from "../../features/relay/service";
import { ClaudeLogoIcon } from "../../shared/design-system/icons";
import { provideAgentLists, provideReviews } from "./agent-lists";
import { claudeState } from "./claude-state";
import { ClaudePage, ClaudeWindows } from "./lazy";
import { provideAgentLists } from "./plugin-list";
import { CLAUDE_PLUGIN, claudePlugin } from "./plugin-switch";
import { turnOnWindow } from "./turn-on";
import { useClaudeWindow } from "./windows";

const CARD = "claude";
const PLUGIN_CARD = `${CLAUDE_PLUGIN}/credentials`;

const noSubscribe = () => () => {};
const nothing = () => undefined;

type Sources = Readonly<{
  agents?: Agents | undefined;
  relay?: RelayData | undefined;
  openMachines?: (() => void) | undefined;
}>;
let sources: Sources = {};

function useConnection(): ReturnType<RelayData["snapshot"]> | undefined {
  const { relay } = sources;
  return useSyncExternalStore(
    relay?.subscribe ?? noSubscribe,
    relay?.snapshot ?? nothing,
    relay?.snapshot ?? nothing,
  );
}

/** The page is on screen, or was a moment ago: turning Claude on or off swaps
 * the card that holds it. */
let onScreen = false;
const HANDOVER_MS = 2000;
let leaving: ReturnType<typeof setTimeout> | undefined;
function pageShown() {
  clearTimeout(leaving);
  onScreen = true;
  return () => {
    leaving = setTimeout(() => {
      onScreen = false;
    }, HANDOVER_MS);
  };
}

/** Settings → Claude. `credentials` is what the original plugin adds. */
export function ClaudeSettingsPage({
  credentials,
  asked,
}: {
  credentials?: (embedded: boolean) => ReactNode;
  /** Opened to add or change that key. */
  asked?: boolean;
}) {
  const connection = useConnection();
  // Its windows come with the Self-hosted Agents plugin; without that, the
  // original page is all there is.
  if (!sources.agents && credentials) return credentials(false);
  return (
    <ClaudePage
      agents={sources.agents}
      session={connection?.status === "ready" ? connection.session : undefined}
      openMachines={sources.openMachines}
      credentials={credentials}
      keyAsked={asked}
      onShown={pageShown}
    />
  );
}

function Windows({ navigation }: { navigation: Navigation }) {
  const connection = useConnection();
  const turningOn = useSyncExternalStore(
    turnOnWindow.subscribe,
    turnOnWindow.snapshot,
    turnOnWindow.snapshot,
  );
  const shown = useClaudeWindow();
  return turningOn || shown ? (
    <ClaudeWindows
      agents={sources.agents}
      connection={connection}
      navigation={navigation}
    />
  ) : null;
}

/** Registers the windows, and the page while the original plugin is off. */
export function registerOneClaude(
  ctx: Context,
  given: Pick<Sources, "relay"> & { openMachines(): void },
) {
  ctx.inject(["agentProtection"], (scope) => {
    scope.effect(() => provideReviews(scope.agentProtection));
  });
  ctx.inject(["agents", "pages", "navigation", "settingsCards"], (scope) => {
    const { navigation, agents } = scope;
    scope.effect(() => {
      const mine: Sources = { ...given, agents };
      sources = mine;
      return () => {
        if (sources === mine) sources = {};
      };
    });
    scope.effect(() => provideAgentLists(agents));
    scope.pages.registerOverlay({
      id: "claude",
      component: () => <Windows navigation={navigation} />,
    });
    scope.settingsCards.register({
      id: CARD,
      title: "Claude",
      icon: ClaudeLogoIcon,
      group: "Plugins",
      visibility: {
        // The original plugin's card takes over while that plugin is on.
        snapshot: () =>
          claudeState().host.snapshot().desktop &&
          claudePlugin.enabled() === false,
        subscribe: claudePlugin.subscribe,
        ensure: () => () => {},
      },
      component: () => <ClaudeSettingsPage />,
    });
    scope.effect(() => {
      let last = claudePlugin.enabled();
      return claudePlugin.subscribe(() => {
        const now = claudePlugin.enabled();
        if (now === last) return;
        const known = last !== undefined;
        last = now;
        if (known && now !== undefined && onScreen)
          void navigation.open({
            version: 1,
            kind: "settings",
            section: now
              ? PLUGIN_CARD
              : `${scope.pluginOwner?.id ?? "local.buzz-host"}/${CARD}`,
          });
      });
    });
  });
}
