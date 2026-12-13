import { useSyncExternalStore } from "react";
import type { Context } from "../../plugins/author";
import type { RelaySession } from "../../features/relay/session";
import { avatarMedia } from "../../shared/avatar-source";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  CaretRightIcon,
  CircleIcon,
  StopIcon,
  XIcon,
} from "../../shared/design-system/icons";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { Switch } from "../../shared/design-system/ui/Switch";
import { AttentionSonar } from "../watching/AttentionSonar";
import { useProfiles } from "./AgentShareAccess";
import { pluginUi } from "../../features/plugin-ui/service";
// The Attention tab's layout classes (cards, table rows, disclosures), so a
// plugin's agent tab can read as the Attention tab does.
import "../watching/AttentionPage.css";

type ProfileAvatarProps = {
  pubkey: string;
  name: string;
  /** A picture the caller already has; else the profile's. */
  picture?: string | undefined;
  agent?: boolean | undefined;
  size?: "tiny" | "compact" | "small" | "default" | "large" | undefined;
};

function SessionAvatar({
  session,
  pubkey,
  name,
  picture,
  agent,
  size,
}: ProfileAvatarProps & { session: RelaySession }) {
  const profiles = useProfiles(session, [pubkey.toLowerCase()]);
  const profile = profiles.get(pubkey.toLowerCase());
  return (
    <Avatar
      src={avatarMedia(picture || profile?.picture, session.media)}
      alt=""
      fallback={name || profile?.name || pubkey}
      size={size ?? "small"}
      shape={agent === false ? "circle" : "squircle"}
    />
  );
}

/** Local patch: more of Buzz's own controls for an outside agent type's tab
 * (Buzz's Attention tab is built from these), added to `agentUi`. */
export function pluginAgentUi(relay: Context["relay"]) {
  /** A person's or agent's avatar by pubkey, from the current community's
   * profiles (initial until it loads). */
  function ProfileAvatar(props: ProfileAvatarProps) {
    const connection = useSyncExternalStore(
      relay.subscribe,
      relay.snapshot,
      relay.snapshot,
    );
    if (connection.status === "ready" && /^[0-9a-f]{64}$/i.test(props.pubkey))
      return <SessionAvatar {...props} session={connection.session} />;
    return (
      <Avatar
        src={props.picture?.startsWith("data:") ? props.picture : undefined}
        alt=""
        fallback={props.name || props.pubkey}
        size={props.size ?? "small"}
        shape={props.agent === false ? "circle" : "squircle"}
      />
    );
  }
  return {
    Switch,
    // Buzz's confirm dialog, as plugins get it, for one-click actions that
    // stop work (Orchestrator's Stop all).
    AlertDialog: pluginUi.AlertDialog,
    EmptyState,
    ProfileAvatar,
    AttentionSonar,
    Menu: Object.freeze({
      Root: MenuRoot,
      Trigger: MenuTrigger,
      Popup: MenuPopup,
      Item: MenuItem,
      Group: MenuGroup,
      GroupLabel: MenuGroupLabel,
      Separator: MenuSeparator,
    }),
    icons: Object.freeze({
      ArrowClockwiseIcon,
      ArrowSquareOutIcon,
      CaretRightIcon,
      CircleIcon,
      StopIcon,
      XIcon,
    }),
  };
}
