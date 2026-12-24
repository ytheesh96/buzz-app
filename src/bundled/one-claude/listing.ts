// Claude's row in Settings → Plugins. Its switch is Claude on this computer,
// not only the original plugin, so the row says and does that.
import { useMemo } from "react";
import type { Catalog, PluginInfo } from "../../plugins/types";
import { useRemoteMachines } from "../../features/agents/remote-machines";
import { type ClaudeState, claudeState, useClaude } from "./claude-state";
import { needsSignIn } from "./claude-status";
import { isAlwaysOn, isWhileOpen, useOffered } from "./plugin-list";
import { CLAUDE_PLUGIN } from "./plugin-switch";
import { turnOnWindow } from "./turn-on";
import { openTurnOff } from "./windows";

const isClaude = (plugin: PluginInfo) =>
  plugin.source === "bundled" && plugin.manifest.id === CLAUDE_PLUGIN;

const LINES = {
  on: "On for this computer. Agents answer even when Buzz is closed.",
  signIn: "Not signed in. Agents here can't answer until you sign in.",
  app: "Answers only while Buzz is open.",
  old: "Update this machine to keep agents answering when Buzz is closed.",
  off: "Agents that use Claude.",
} as const;

type Listed = PluginInfo & { note?: string; unlisted?: boolean };

/** AIs a machine brings itself. Not plugins: the list only says who has them. */
const ON_MACHINES = [
  ["hermes", "Hermes"],
  ["antigravity", "Antigravity"],
] as const;
const machineAi = (id: string, name: string, note: string): Listed => ({
  manifest: {
    id: `local.buzz-host.${id}`,
    name,
    apiVersion: 1,
    description: `Runs on a machine that has ${name} installed.`,
    discovery: { category: "agents" },
  } as PluginInfo["manifest"],
  source: "bundled",
  enabled: false,
  revision: "",
  previous: null,
  reloadable: false,
  error: null,
  note,
});

export function useClaudeListing(
  catalog: Catalog | undefined,
  state: ClaudeState = claudeState(),
) {
  const { here } = useClaude(state);
  const signIn =
    here.state === "on" &&
    here.status !== undefined &&
    needsSignIn(here.status);
  const line = LINES[signIn ? "signIn" : (here.state as keyof typeof LINES)];
  const on = here.state === "on";
  const offered = useOffered();
  const machines = useRemoteMachines();
  const hereId = here.machine?.id;
  const listed = useMemo(() => {
    // Without always-on agents, the plugins are all there is to list.
    const always = catalog?.plugins.some(isAlwaysOn);
    if (!catalog || !(always || line)) return catalog;
    const plugins = catalog.plugins.map((plugin): Listed => {
      if (isAlwaysOn(plugin)) return { ...plugin, unlisted: true };
      if (always && isWhileOpen(plugin))
        return offered(plugin.manifest.id)
          ? {
              ...plugin,
              manifest: { ...plugin.manifest, description: LINES.app },
            }
          : { ...plugin, unlisted: true };
      return line && isClaude(plugin)
        ? {
            ...plugin,
            enabled: plugin.enabled || on,
            manifest: { ...plugin.manifest, description: line },
          }
        : plugin;
    });
    if (always)
      for (const [id, name] of ON_MACHINES) {
        const having = machines.filter(({ runtimes }) =>
          runtimes?.includes(id),
        );
        const [first] = having;
        plugins.push(
          machineAi(
            id,
            name,
            !first
              ? "Not on your machines"
              : having.length > 1
                ? `On ${having.length} machines`
                : `On ${first.id === hereId ? "this computer" : first.name}`,
          ),
        );
      }
    return { ...catalog, plugins };
  }, [catalog, line, on, offered, machines, hereId]);
  return {
    catalog: listed,
    /** The row's button, when it isn't the plugin's own Enable or Disable. */
    label: (plugin: PluginInfo) =>
      !isClaude(plugin)
        ? undefined
        : signIn
          ? "Sign in"
          : here.state === "app"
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
