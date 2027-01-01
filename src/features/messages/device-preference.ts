import { useSyncExternalStore } from "react";
import type { DeviceSetting, SettingValue } from "../../shared/device-settings";

const unsavedError =
  "This choice is active, but could not be saved on this device. Try again.";

/** A device-local on/off choice. Missing or unknown values read as `fallback`,
 * and so does unreadable storage unless `unreadable` says otherwise. */
export function devicePreference(
  preferenceKey: string,
  changedEvent: string,
  fallback = false,
  unreadable = fallback,
) {
  return deviceChoicePreference<boolean>(
    preferenceKey,
    changedEvent,
    unreadable,
    (saved) => saved === "on" || (fallback && saved !== "off"),
    (enabled) => (enabled ? "on" : "off"),
  );
}

/** A device-local choice with an independent unsaved fallback. `parse` turns
 * missing or unknown values into a choice; unreadable storage and server
 * renders use `fallback`. */
export function deviceChoicePreference<T extends SettingValue>(
  preferenceKey: string,
  changedEvent: string,
  fallback: T,
  parse: (saved: string | null) => T,
  serialize: (value: T) => string = String,
) {
  let unsavedPreference: T | undefined;

  function read(): T {
    if (unsavedPreference !== undefined) return unsavedPreference;
    try {
      return parse(localStorage.getItem(preferenceKey));
    } catch {
      return fallback;
    }
  }
  function subscribe(listener: () => void) {
    if (typeof window === "undefined") return () => {};
    const storage = (event: StorageEvent) => {
      if (event.key !== preferenceKey && event.key !== null) return;
      unsavedPreference = undefined;
      listener();
    };
    window.addEventListener(changedEvent, listener);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener(changedEvent, listener);
      window.removeEventListener("storage", storage);
    };
  }
  function usePreference() {
    return useSyncExternalStore(subscribe, read, () => fallback);
  }
  const unsaved = () => (unsavedPreference === undefined ? null : unsavedError);
  /** The save failure for the active unsaved choice, until it is saved. */
  function useSaveError() {
    return useSyncExternalStore(subscribe, unsaved);
  }
  function set(value: T): string | null {
    let error: string | null = null;
    unsavedPreference = value;
    try {
      localStorage.setItem(preferenceKey, serialize(value));
      unsavedPreference = undefined;
    } catch {
      error = unsavedError;
    }
    if (typeof window !== "undefined")
      window.dispatchEvent(new Event(changedEvent));
    return error;
  }

  /** Spread into the `DeviceSetting` that offers this choice to agents. */
  const setting: Pick<DeviceSetting, "read" | "write" | "subscribe"> = {
    read: () => ({ value: read(), unsaved: unsaved() }),
    write: (value) => {
      set(value as T);
    },
    subscribe,
  };

  return {
    read,
    unsaved,
    subscribe,
    usePreference,
    useSaveError,
    set,
    setting,
  };
}
