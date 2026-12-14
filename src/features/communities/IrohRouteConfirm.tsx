import { useSyncExternalStore } from "react";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import {
  confirmIrohRouteChange,
  dismissIrohRouteChange,
  irohRouteChanges,
} from "./invite-iroh-route";

const DESCRIPTIONS = {
  add: "Buzz will reach this community over the private link the invite carries, instead of its public address.",
  refresh:
    "The invite carries a newer address for the private link Buzz already uses.",
  replace:
    "The private address will change: Buzz will reach this community through a different private link than the one saved. Only continue if you trust who sent this invite.",
} as const;

/**
 * Asks before a fresh invite changes how Buzz reaches a community it already
 * has: opening the link saves nothing until the person confirms here.
 */
export function IrohRouteConfirm() {
  const change = useSyncExternalStore(
    irohRouteChanges.subscribe,
    irohRouteChanges.snapshot,
  );
  if (!change) return null;
  const replace = change.change === "replace";
  return (
    <AlertDialog
      title={
        replace
          ? `Change the private address for ${change.host}?`
          : `Use the private link for ${change.host}?`
      }
      description={DESCRIPTIONS[change.change]}
      onClose={dismissIrohRouteChange}
      actions={
        <>
          <Button onClick={dismissIrohRouteChange}>
            {replace ? "Keep current address" : "Not now"}
          </Button>
          <Button
            variant={replace ? "destructive" : "prominent"}
            onClick={() => void confirmIrohRouteChange()}
          >
            {replace ? "Change address" : "Use private link"}
          </Button>
        </>
      }
    />
  );
}
