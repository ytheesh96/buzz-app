import { useRef, useSyncExternalStore } from "react";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import {
  confirmIrohRouteChange,
  dismissIrohRouteChange,
  irohRouteChanges,
} from "./invite-iroh-route";

const DESCRIPTIONS = {
  join: "Buzz will reach this community through it instead of its public address. Choose Not now to keep using the public address.",
  add: "Buzz will reach this community over the private link the invite carries, instead of its public address.",
  refresh:
    "The invite carries a newer address for the private link Buzz already uses.",
  replace:
    "The private address will change: Buzz will reach this community through a different private link than the one saved. Only continue if you trust who sent this invite.",
} as const;

/**
 * Asks before an invite's private route changes how Buzz reaches a community,
 * on a first join or for one it already has: nothing is saved until the
 * person confirms here.
 */
export function IrohRouteConfirm() {
  const change = useSyncExternalStore(
    irohRouteChanges.subscribe,
    irohRouteChanges.snapshot,
  );
  const use = useRef<HTMLButtonElement>(null);
  if (!change) return null;
  const replace = change.change === "replace";
  const join = change.change === "join";
  return (
    <AlertDialog
      title={
        replace
          ? `Change the private address for ${change.host}?`
          : join
            ? `This invite includes a private address for ${change.host}. Use it?`
            : `Use the private link for ${change.host}?`
      }
      description={DESCRIPTIONS[change.change]}
      // A first join defaults to using the invite's address.
      initialFocus={join ? use : undefined}
      onClose={dismissIrohRouteChange}
      actions={
        <>
          <Button onClick={dismissIrohRouteChange}>
            {replace ? "Keep current address" : "Not now"}
          </Button>
          <Button
            ref={use}
            variant={replace ? "destructive" : "prominent"}
            onClick={() => void confirmIrohRouteChange()}
          >
            {replace ? "Change address" : join ? "Use it" : "Use private link"}
          </Button>
        </>
      }
    />
  );
}
