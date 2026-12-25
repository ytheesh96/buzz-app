import { useSyncExternalStore } from "react";
import type { PluginManager } from "../plugins/manager";
import { Button } from "../shared/design-system/ui/Button";

const MINI_APPS = "local.mini-apps";

/** Whether a block in `language` is a mini app and this device has the Mini
 * apps plugin, turned off. */
export function offersMiniApps(plugins: PluginManager, language: string) {
  if (language.toLowerCase() !== "mini-app") return false;
  const { configuration } = plugins.snapshot();
  return (
    configuration.status === "ready" &&
    configuration.catalog.plugins.some(
      ({ manifest, enabled }) => manifest.id === MINI_APPS && !enabled,
    )
  );
}

/** Shown for a mini app's code while the plugin that runs it is off. */
export function MiniAppsOffer({ plugins }: { plugins: PluginManager }) {
  const { busy, error } = useSyncExternalStore(
    plugins.subscribe,
    plugins.snapshot,
  );
  return (
    <div className="grid justify-items-start gap-2 p-3 whitespace-normal">
      <span className="text-body-sm font-semibold">This is a mini app</span>
      <span className="text-body-sm text-subtle">
        Turn on Mini apps to use it. Mini apps run sealed off from Buzz and the
        internet.
      </span>
      <Button
        size="sm"
        disabled={busy}
        focusableWhenDisabled
        onClick={() => void plugins.change("enable", MINI_APPS)}
      >
        Turn on Mini apps
      </Button>
      {error && (
        <span role="alert" className="text-body-sm text-danger">
          {error}
        </span>
      )}
    </div>
  );
}
