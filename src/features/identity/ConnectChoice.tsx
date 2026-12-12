import { Avatar } from "../../shared/design-system/ui/Avatar";
import { OnboardingBack } from "./OnboardingBack";
import { Button } from "../../shared/design-system/ui/Button";

/**
 * Pause on a found community that this build's Builderlab does not host (one
 * it hosts signs in at once for a typed address, or asks on the invited page
 * for a link), before any sign-in: the relay cannot sign the
 * user in, but Buzz still needs a key. Someone new creates one here, with no
 * account. Connect runs the build portal's sign-in (the key it creates is
 * linked to that account, with automatic backup); the import brings a key with
 * no account to link it to. Whichever it is, setup ends on Join Community for
 * the found address.
 */
export function ConnectChoice({
  host,
  onCreate,
  onConnect,
  onImport,
  onBack,
}: {
  /** The found community's host, as the find page shows it. */
  host: string;
  /** The user is new: make a key here, with no account. */
  onCreate: () => void;
  /** Sign in at the build portal; absent in a build without one. */
  onConnect?: (() => void) | undefined;
  /** The user already has a key: open the import page. */
  onImport: () => void;
  /** Return to the landing with the address kept. */
  onBack: () => void;
}) {
  return (
    <>
      <div>
        <h1
          id="welcome-title"
          tabIndex={-1}
          className="text-heading text-standard"
        >
          Connect to your community
        </h1>
        <p className="mt-2 text-body text-subtle">
          New to Buzz? Create a key on this computer. You don’t need an account.
          If you’ve used Buzz before, use the key you have
          {onConnect ? " or sign in" : ""}, so you stay the same person.
        </p>
      </div>
      <div
        className="flex w-full items-center gap-3 p-4 text-left"
        style={{
          background: "var(--affordance-subtle)",
          borderRadius: "var(--radius-control)",
        }}
      >
        <Avatar alt="" fallback={host} fallbackSurface="panel" size="large" />
        <span className="min-w-0 flex-1 break-all text-body-sm text-standard">
          {host}
        </span>
      </div>
      <div className="flex flex-col gap-2">
        <Button variant="prominent" size="lg" onClick={onCreate}>
          Create a key on this computer
        </Button>
        <Button size="lg" data-return-focus="import" onClick={onImport}>
          Use an existing key
        </Button>
        {onConnect && (
          <Button size="lg" data-return-focus="sign-in" onClick={onConnect}>
            Sign in with Builderlab
          </Button>
        )}
      </div>
      <div data-onboarding-actions="">
        <OnboardingBack onClick={onBack} />
      </div>
    </>
  );
}
