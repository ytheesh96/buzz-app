// Which harnesses and parts Buzz offers, by plugin. The plugins themselves stay
// registered: agents that use one keep running, and only these lists change.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { SELF_HOSTED_TYPE_KEY } from "../../features/agents/remote-machines";
import type { RegisteredAgentType } from "../../features/agents/service";
import { localBuzzHost } from "../../features/agents/local-buzz-host";
import type { PluginManager } from "../../plugins/manager";
import type { PluginInfo } from "../../plugins/types";
import {
  agentLists,
  readReviews,
  reviewsWith,
  subscribeAgentLists,
} from "./agent-lists";
import { CLAUDE_PLUGIN, pluginSwitch } from "./plugin-switch";

/** The plugin that starts the background program. */
const HOST_PLUGIN = "local.buzz-host";
/** Parts of always-on agents: on for everyone, with nothing to choose. */
const ALWAYS_ON: ReadonlySet<string> = new Set([
  HOST_PLUGIN,
  "local.buzz-host.orchestrator",
  "local.buzz-host.viewport",
]);
/** Harnesses that can't answer with Buzz closed yet: offered where one is in use. */
const WHILE_OPEN: ReadonlySet<string> = new Set([
  "buzz.codex",
  "buzz.goose",
  "buzz.pi",
  "buzz.acp",
]);

const bundled = (plugin: PluginInfo, ids: ReadonlySet<string>) =>
  plugin.source === "bundled" && ids.has(plugin.manifest.id);
export const isAlwaysOn = (plugin: PluginInfo) => bundled(plugin, ALWAYS_ON);
export const isWhileOpen = (plugin: PluginInfo) => bundled(plugin, WHILE_OPEN);

/** An agent type's key starts with its plugin's id. */
const pluginOf = (typeKey: string) => typeKey.slice(0, typeKey.indexOf("/"));

/** The ids of the plugins whose agents Buzz runs that some agent, or a
 * security review, uses. */
const inUse = () => {
  const { agents = [], running = [] } = agentLists() ?? {};
  const ids = new Set(
    [...agents, ...running].map((agent) => pluginOf(agent.type)),
  );
  return [...WHILE_OPEN, CLAUDE_PLUGIN]
    .filter((id) => ids.has(id) || reviewsWith(id))
    .join(" ");
};

function useInUse() {
  useEffect(() => void readReviews(), []);
  return useSyncExternalStore(subscribeAgentLists, inUse, inUse);
}

/** The agent types to set up in Settings → Agent setup. Claude has its own
 * page, so there it is only for the agents Buzz runs with it. */
export function useTypesToSetUp<T extends Pick<RegisteredAgentType, "key">>(
  types: readonly T[],
): readonly T[] {
  const used = useInUse();
  return useMemo(() => {
    if (!types.some(({ key }) => key === SELF_HOSTED_TYPE_KEY)) return types;
    const ids = used.split(" ");
    return types.filter(({ key }) => {
      const id = pluginOf(key);
      return !(WHILE_OPEN.has(id) || id === CLAUDE_PLUGIN) || ids.includes(id);
    });
  }, [types, used]);
}

/** Whether a harness is offered, by its plugin's id or an agent type's key. */
export function useOffered(): (idOrTypeKey: string) => boolean {
  const used = useInUse();
  return useCallback(
    (idOrTypeKey) => {
      const id = idOrTypeKey.includes("/")
        ? pluginOf(idOrTypeKey)
        : idOrTypeKey;
      return !WHILE_OPEN.has(id) || used.split(" ").includes(id);
    },
    [used],
  );
}

/** Turns the always-on parts back on where one was once turned off: the list
 * no longer has their switch. Tried once each while Buzz is open. A background
 * program that was stopped meanwhile stays off. */
export function keepPartsOn(
  plugins: Pick<PluginManager, "snapshot" | "subscribe" | "change">,
  host: Pick<ReturnType<typeof localBuzzHost>, "keepStopped"> = localBuzzHost(),
): () => void {
  const tried = new Set<string>();
  const check = () => {
    const { configuration } = plugins.snapshot();
    if (configuration.status !== "ready") return;
    for (const plugin of configuration.catalog.plugins) {
      const { id } = plugin.manifest;
      if (!isAlwaysOn(plugin) || plugin.enabled || tried.has(id)) continue;
      tried.add(id);
      const before = id === HOST_PLUGIN ? host.keepStopped() : undefined;
      void Promise.resolve(before)
        .then(() => pluginSwitch(plugins, id).set(true))
        .catch(() => {});
    }
  };
  const stop = plugins.subscribe(check);
  check();
  return stop;
}
