import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Button } from "../../shared/design-system/ui/Button";

/** Native restore's answer when the credential store itself failed
 * (`identity.rs`, `credentials::Error::Unavailable`). On Linux that means no
 * Secret Service answered: none is installed or running. */
export const STORAGE_UNAVAILABLE =
  "Your identity could not be accessed in secure storage. Unlock your credential store and retry without changing keys.";
/** Native restore's answer when the store refused: on Linux, a locked keyring
 * whose unlock prompt was dismissed (`credentials::Error::Denied`). */
export const STORAGE_DENIED =
  "Secure storage access was denied. Allow access and retry; nothing was changed.";

export const SECURE_STORAGE_HELP =
  "https://github.com/ytheesh96/buzz-app/blob/patched/docs/buzz-help.md#secure-storage-on-linux";

export type SecureStorageIssue = "missing" | "locked" | "other";

/** What went wrong with secure storage, from native restore's error. Only
 * Linux can be missing a store: Keychain and Credential Manager always exist. */
export function secureStorageIssue(
  error: string,
  platform = typeof navigator === "undefined" ? "" : navigator.userAgent,
): SecureStorageIssue {
  if (error === STORAGE_DENIED) return "locked";
  if (error === STORAGE_UNAVAILABLE && /Linux/i.test(platform))
    return "missing";
  return "other";
}

const MESSAGES: Record<Exclude<SecureStorageIssue, "other">, string> = {
  missing:
    "Buzz keeps your key in your system keyring, and none is running on this computer. Install or start one, such as GNOME Keyring (gnome-keyring) or KWallet, then retry.",
  locked:
    "Your system keyring is locked, or Buzz wasn't allowed to use it. Unlock it when your system asks, then retry. Nothing was changed.",
};

function openHelp() {
  if (isTauri())
    void invoke("plugin:opener|open_url", { url: SECURE_STORAGE_HELP }).catch(
      () => {},
    );
  else window.open(SECURE_STORAGE_HELP, "_blank", "noopener,noreferrer");
}

/** The first screen's way forward when secure storage can't be used: what is
 * wrong in plain words, Retry, how to fix it, and Quit. */
export function SecureStorageProblem({
  error,
  retry,
}: {
  error: string;
  retry: () => void;
}) {
  const issue = secureStorageIssue(error);
  // On a Mac, closing the window keeps Buzz running; Quit is the menu's.
  const quit =
    isTauri() && !/Mac/i.test(navigator.platform)
      ? () => void getCurrentWindow().close()
      : undefined;
  return (
    <>
      <p role="alert">{issue === "other" ? error : MESSAGES[issue]}</p>
      <Button variant="prominent" onClick={retry}>
        Retry secure storage access
      </Button>
      {issue !== "other" && (
        <Button variant="subtle" onClick={openHelp}>
          Learn how
        </Button>
      )}
      {quit && (
        <Button variant="subtle" onClick={quit}>
          Quit Buzz
        </Button>
      )}
    </>
  );
}
