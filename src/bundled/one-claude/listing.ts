// Claude's row in Settings → Plugins. Its switch is Claude on this computer,
// not only the original plugin, so the row's button does that.
import { useMemo } from "react";
import type { Catalog, PluginInfo } from "../../plugins/types";
import { type ClaudeState, claudeState, useClaude } from "./claude-state";
import { needsSignIn } from "./claude-status";
import { CLAUDE_PLUGIN } from "./plugin-switch";
import { turnOnWindow } from "./turn-on";
import { openTurnOff } from "./windows";

const isClaude = (plugin: PluginInfo) =>
  plugin.source === "bundled" && plugin.manifest.id === CLAUDE_PLUGIN;

export function useClaudeListing(
  catalog: Catalog | undefined,
  state: ClaudeState = claudeState(),
) {
  const { here } = useClaude(state);
  const signIn =
    here.state === "on" &&
    here.status !== undefined &&
    needsSignIn(here.status);
  const on = here.state === "on";
  const listed = useMemo(
    () =>
      on && catalog
        ? {
            ...catalog,
            plugins: catalog.plugins.map((plugin) =>
              isClaude(plugin) ? { ...plugin, enabled: true } : plugin,
            ),
          }
        : catalog,
    [catalog, on],
  );
  return {
    catalog: listed,
    /** The row's button, when it isn't the plugin's own Enable or Disable. */
    label: (plugin: PluginInfo) =>
      !isClaude(plugin)
        ? undefined
        : signIn
          ? "Sign in"
          : here.state === "app" || here.state === "off"
            ? "Turn on"
            : here.state === "old"
              ? "Update"
              : undefined,
    /** True when Claude's own window takes the press. */
    toggle(plugin: PluginInfo): boolean {
      if (
        !isClaude(plugin) ||
        here.state === "unavailable" ||
        !turnOnWindow.mounted()
      )
        return false;
      // The row's one button is the next step; Settings → Claude has the switch.
      if (signIn) turnOnWindow.open(undefined, { goal: "sign-in" });
      else if (here.state === "old")
        turnOnWindow.open(undefined, { update: true });
      // No answer: only what Buzz runs itself can be turned off.
      else if (plugin.enabled && here.state !== "app") openTurnOff();
      else turnOnWindow.open();
      return true;
    },
  };
}
