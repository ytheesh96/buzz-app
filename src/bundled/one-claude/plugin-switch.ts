// The original Claude plugin's on/off, which starts and stops the Claude agents
// Buzz runs itself. The host hands over this one plugin's switch only
// (app/plugin-request-feature.tsx); nothing here can change another plugin.
import type { PluginManager } from "../../plugins/manager";

export const CLAUDE_PLUGIN = "buzz.claude-code";
/** The agents Buzz itself runs with Claude, while it is open. */
export const APP_CLAUDE_TYPE = `${CLAUDE_PLUGIN}/claude-code`;

export type PluginSwitch = Readonly<{
  /** Undefined until the plugin list has loaded. */
  enabled(): boolean | undefined;
  subscribe(listener: () => void): () => void;
  /** False when it couldn't be changed. */
  set(enabled: boolean): Promise<boolean>;
}>;

export type ClaudePluginSwitch = PluginSwitch;

const BUSY_WAIT_MS = 10_000;

type Plugins = Pick<PluginManager, "snapshot" | "subscribe" | "change">;

export const claudePluginSwitch = (plugins: Plugins): ClaudePluginSwitch =>
  pluginSwitch(plugins, CLAUDE_PLUGIN);

export function pluginSwitch(plugins: Plugins, id: string): PluginSwitch {
  const enabled = () => {
    const { configuration } = plugins.snapshot();
    return configuration.status === "ready"
      ? configuration.catalog.plugins.find(
          (plugin) => plugin.manifest.id === id,
        )?.enabled
      : undefined;
  };
  /** Another plugin change in progress refuses this one, so it goes first. */
  const free = () =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const stop = plugins.subscribe(() => {
        if (!plugins.snapshot().busy) done();
      });
      const timer = setTimeout(done, BUSY_WAIT_MS);
      if (!plugins.snapshot().busy) done();
    });
  return {
    enabled,
    subscribe: plugins.subscribe,
    async set(next) {
      // First: a change still under way can be this plugin's own.
      await free();
      if (enabled() === next) return true;
      await plugins.change(next ? "enable" : "disable", id);
      return enabled() === next;
    },
  };
}

let current: ClaudePluginSwitch | undefined;
const listeners = new Set<() => void>();

export function provideClaudePlugin(next: ClaudePluginSwitch): () => void {
  current = next;
  for (const listener of listeners) listener();
  return () => {
    if (current !== next) return;
    current = undefined;
    for (const listener of listeners) listener();
  };
}

/** Whichever switch the host provided, now or later. */
export const claudePlugin: ClaudePluginSwitch = {
  enabled: () => current?.enabled(),
  subscribe(listener) {
    let stop = current?.subscribe(listener);
    const changed = () => {
      stop?.();
      stop = current?.subscribe(listener);
      listener();
    };
    listeners.add(changed);
    return () => {
      listeners.delete(changed);
      stop?.();
    };
  },
  set: async (enabled) => (await current?.set(enabled)) ?? false,
};
