import { Button } from "../../shared/design-system/ui/Button";
import { PrivateKey } from "./PrivateKey";
import type { Identity } from "./service";

/**
 * A key was just made on this device with no account to back it up: say so
 * while it is easy to copy. Continue never waits for a copy.
 */
export function KeyCreated({
  identity,
  onContinue,
}: {
  identity: Identity;
  onContinue: () => void;
}) {
  return (
    <>
      <div>
        <h1
          id="welcome-title"
          tabIndex={-1}
          className="text-heading text-standard"
        >
          Save a copy of your key
        </h1>
        <p className="mt-2 text-body text-subtle">
          This key is your Buzz identity, and it’s saved only on this computer.
          If you lose the computer without a copy, the identity is gone for
          good. Copy it now and keep it somewhere safe, such as a password
          manager.
        </p>
      </div>
      <PrivateKey identity={identity} />
      <p className="m-0 text-body-sm text-subtle">
        You can copy it later in Settings → Buzz → Identity.
      </p>
      <div data-onboarding-actions="">
        <Button variant="prominent" size="lg" onClick={onContinue}>
          Continue
        </Button>
      </div>
    </>
  );
}
