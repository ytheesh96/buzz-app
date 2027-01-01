import type { DeviceSetting } from "../../shared/device-settings";
import { devicePreference } from "./device-preference";

/** Device-local choice to turn an emoticon typed in a message, such as :D, into
 * its emoji. On unless turned off. */
const preference = devicePreference(
  "buzz-message-emoticons.v1",
  "buzz-message-emoticons-changed",
  true,
);
export const { read: emoticonPreference, set: setEmoticonPreference } =
  preference;
export function useEmoticonPreference() {
  return {
    enabled: preference.usePreference(),
    unsaved: preference.useSaveError() !== null,
  };
}

/** Converting typed emoticons to emoji in messages, as a device setting. */
export const emoticonSetting = {
  key: "conversations.convert_emoticons",
  description:
    "Turns an emoticon typed as its own word in a message, such as :D or <3, into its emoji when Space or Enter ends it.",
  schema: { type: "boolean" },
  ...preference.setting,
} as const satisfies DeviceSetting;
