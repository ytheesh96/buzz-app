import type { Context } from "@deepseek-ai/cordis";
import type { ConfigurationState } from "./types";

type InstallationSnapshot = Readonly<{
  configuration: ConfigurationState;
  hostOwned: readonly { id: string }[];
  busy: boolean;
  refreshError: string | null;
}>;
type ReadInstallation = () => InstallationSnapshot;
type SubscribeInstallation = (listener: () => void) => () => void;
const installations = new WeakMap<Context, ReadInstallation>();
const subscriptions = new WeakMap<ReadInstallation, SubscribeInstallation>();

/** Host-only catalog evidence. Startup or a failed catalog read stays unknown. */
export function pluginInstalled(ctx: Context, id: string) {
  const snapshot = installations.get(ctx.root)?.();
  if (!snapshot) return;
  if (snapshot.hostOwned.some((plugin) => plugin.id === id)) return true;
  if (snapshot.busy || snapshot.refreshError) return;
  const { configuration } = snapshot;
  if (configuration.status === "ready")
    return configuration.catalog.plugins.some(
      ({ manifest }) => manifest.id === id,
    );
}

/** Host-only: the switch of each plugin that comes with Buzz, as the Plugins
 * page shows it. Others aren't in it, because machines are told these, also one
 * that is shared with the user. Undefined while they aren't known: at startup,
 * during a change, or after a failed read. */
export function pluginSwitches(ctx: Context) {
  const snapshot = installations.get(ctx.root)?.();
  if (!snapshot || snapshot.busy || snapshot.refreshError) return;
  const { configuration } = snapshot;
  if (configuration.status !== "ready") return;
  return new Map(
    configuration.catalog.plugins
      .filter(({ source }) => source === "bundled")
      .map(({ manifest, enabled }) => [manifest.id, enabled]),
  );
}

export function subscribePluginSwitches(ctx: Context, listener: () => void) {
  const read = installations.get(ctx.root);
  return (read && subscriptions.get(read)?.(listener)) ?? (() => {});
}

export function bindPluginInstallation(
  ctx: Context,
  read: ReadInstallation,
  subscribe: SubscribeInstallation,
) {
  const root = ctx.root;
  installations.set(root, read);
  subscriptions.set(read, subscribe);
  return () => {
    if (installations.get(root) === read) installations.delete(root);
  };
}
