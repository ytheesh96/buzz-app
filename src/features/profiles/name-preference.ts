import type { DeviceSetting } from "../../shared/device-settings";
import { deviceChoicePreference } from "../messages/device-preference";
import type { VerifiedProfile } from "../relay/verified-profile";

/** How this device shows people a community has verified. */
export type NamePreference = "username" | "full-name";

/** Device-local; the community's verified display name (the username) by default. */
const preference = deviceChoicePreference<NamePreference>(
  "buzz-name-preference.v1",
  "buzz-name-preference-changed",
  "username",
  (saved) => (saved === "full-name" ? saved : "username"),
);
export const {
  read: namePreference,
  subscribe: subscribeNamePreference,
  usePreference: useNamePreference,
  set: setNamePreference,
} = preference;

/** How verified people appear, as a device setting. */
export const namePreferenceSetting = {
  key: "people.show_by",
  description:
    "How people with verified names appear: their username or their full name.",
  schema: { type: "string", enum: ["username", "full-name"] },
  applies: "In communities that verify names.",
  ...preference.setting,
} as const satisfies DeviceSetting;

/** The name a verified person goes by on this device. */
export function verifiedLabel(
  verified: Pick<VerifiedProfile, "displayName" | "fullName">,
  preference: NamePreference = namePreference(),
) {
  return (
    (preference === "full-name" && verified.fullName) || verified.displayName
  );
}

/**
 * Shown beside a verified person's `label` (their name on this device, before
 * any namesake qualifier): whichever verified name it is not, if any.
 */
export function otherVerifiedName(
  label: string,
  verified: { username?: string | undefined; fullName?: string | undefined },
) {
  if (verified.fullName && verified.fullName !== label)
    return verified.fullName;
  if (verified.username && verified.username !== label)
    return `@${verified.username}`;
  return undefined;
}
