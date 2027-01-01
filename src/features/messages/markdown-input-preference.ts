import type { DeviceSetting } from "../../shared/device-settings";
import { devicePreference } from "./device-preference";

/** Device-local opt-out of the message composer's typed Markdown conversion:
 * delimiters and block markers stay literal source until the message is sent. */
const preference = devicePreference(
  "buzz-message-markdown-as-typed.v1",
  "buzz-message-markdown-as-typed-changed",
);
export const {
  read: markdownAsTypedPreference,
  set: setMarkdownAsTypedPreference,
} = preference;
export function useMarkdownAsTypedPreference() {
  return {
    enabled: preference.usePreference(),
    unsaved: preference.useSaveError() !== null,
  };
}

/** Keeping typed Markdown as literal source in messages, as a device setting. */
export const markdownAsTypedSetting = {
  key: "conversations.disable_live_formatting",
  description:
    "Keeps Markdown typed in messages as plain characters until sent, pastes text without formatting, and drops the formatting toolbar and shortcuts.",
  schema: { type: "boolean" },
  applies:
    "Only typing and pasting in the message box; sent messages still render Markdown.",
  ...preference.setting,
} as const satisfies DeviceSetting;
