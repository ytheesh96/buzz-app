import { useSyncExternalStore } from "react";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { devicePairing, dismissDevicePairing } from "./device-pairing";

/** `123456` as `123 456`, read out digit by digit. */
export function PairingDigits({ code }: { code: string }) {
  return (
    <div className="w-full whitespace-nowrap rounded-xl border border-shell-edge bg-surface px-4 py-4 text-center">
      <span className="sr-only">{code.split("").join(" ")}</span>
      <span
        aria-hidden="true"
        className="font-mono text-title font-semibold tracking-widest"
        data-testid="pairing-digits"
      >
        {code.slice(0, 3)} {code.slice(3)}
      </span>
    </div>
  );
}

/**
 * On the new device: the code to compare while the owner confirms on their
 * device, then the result. Shown over first run and the app alike.
 */
export function DevicePairingPrompt() {
  const state = useSyncExternalStore(
    devicePairing.subscribe,
    devicePairing.snapshot,
  );
  if (!state) return null;
  const close = (
    <Button
      variant={state.phase === "pairing" ? "subtle" : "prominent"}
      onClick={dismissDevicePairing}
    >
      {state.phase === "pairing" ? "Hide" : "Done"}
    </Button>
  );
  if (state.phase === "approved")
    return (
      <AlertDialog
        title="This device is paired"
        description={`Buzz now reaches ${state.host} over its private link.`}
        onClose={dismissDevicePairing}
        actions={close}
      />
    );
  if (state.phase === "failed")
    return (
      <AlertDialog
        title="Couldn't pair this device"
        description={state.reason}
        onClose={dismissDevicePairing}
        actions={close}
      />
    );
  return (
    <AlertDialog
      title={`Pair this device with ${state.host}`}
      description={
        state.code
          ? "Check that the other device shows the same code, then tap Codes match there."
          : "Connecting to the machine's private link…"
      }
      onClose={dismissDevicePairing}
      actions={close}
    >
      {state.code && (
        <div aria-live="polite">
          <PairingDigits code={state.code} />
        </div>
      )}
    </AlertDialog>
  );
}
