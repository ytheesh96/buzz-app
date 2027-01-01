import type { DeviceSetting } from "../../shared/device-settings";
import { devicePreference } from "./device-preference";

/** Device-local opt-in to native spelling correction in the message composer. */
const preference = devicePreference(
  "buzz-message-autocorrect.v1",
  "buzz-message-autocorrect-changed",
);
export const {
  read: messageAutocorrectPreference,
  set: setMessageAutocorrectPreference,
} = preference;
export function useMessageAutocorrectPreference() {
  return {
    enabled: preference.usePreference(),
    unsaved: preference.useSaveError() !== null,
  };
}

/** The composer's spelling-correction opt-in as a device setting. */
export const autocorrectSetting = {
  key: "conversations.autocorrect",
  description: "Lets macOS correct misspelled words in messages.",
  schema: { type: "boolean" },
  applies: "Only in the message box on a Mac.",
  ...preference.setting,
} as const satisfies DeviceSetting;
