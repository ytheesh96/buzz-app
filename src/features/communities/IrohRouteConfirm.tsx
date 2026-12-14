import { useRef, useSyncExternalStore } from "react";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { showHostToast } from "../../shared/design-system/ui/Toast";
import {
  confirmIrohRouteChange,
  declineIrohRouteChange,
  irohRouteChanges,
  type IrohRouteChange,
} from "./invite-iroh-route";

/** Saves the confirmed route; a native refusal says so instead of failing
 * silently (nothing waits to be saved then). */
async function confirm(change: IrohRouteChange) {
  if (!(await confirmIrohRouteChange()))
    showHostToast(
      `Couldn’t save the private address for ${change.host}. Buzz keeps using its current address.`,
      "error",
    );
}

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
  const notNow = useRef<HTMLButtonElement>(null);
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
      // Right after "Publish profile & open", a repeated Enter must not
      // accept: focus starts on Not now, though Use it stays the visual
      // default.
      initialFocus={join ? notNow : undefined}
      onClose={declineIrohRouteChange}
      actions={
        <>
          <Button ref={notNow} onClick={declineIrohRouteChange}>
            {replace ? "Keep current address" : "Not now"}
          </Button>
          <Button
            variant={replace ? "destructive" : "prominent"}
            onClick={() => void confirm(change)}
          >
            {replace ? "Change address" : join ? "Use it" : "Use private link"}
          </Button>
        </>
      }
    />
  );
}
