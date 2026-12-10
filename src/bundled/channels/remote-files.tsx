// The Files button and tab. The panel itself loads when it first opens.
import type { ComponentProps } from "react";
import type { Context } from "@deepseek-ai/cordis";
import {
  useRemoteMachines,
  useRemoteMachineStatuses,
} from "../../features/agents/remote-machines";
import { usePanelTabTitle } from "../../features/panels/PanelWorkspace";
import type {
  ChannelLauncherProps,
  PanelProps,
} from "../../features/panels/service";
import { FolderOpenIcon } from "../../shared/design-system/icons";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { lazyComponent } from "../../shared/lazy-component";
import type { RemoteFilesPanel as FilesPanel } from "./remote-files-panel";

const FILES_TARGET = "buzz.files";

const RemoteFilesPanel = lazyComponent<ComponentProps<typeof FilesPanel>>(() =>
  import("./remote-files-panel").then((module) => module.RemoteFilesPanel),
);

// One element keeps the tab identity stable across renders.
const tabIcon = <FolderOpenIcon size="1rem" />;

function Launcher({ toggle, pressed }: ChannelLauncherProps) {
  const machines = useRemoteMachines();
  const statuses = useRemoteMachineStatuses();
  // No machines is the only reason to hide; an unreachable one keeps the
  // button, and the panel says what is wrong.
  if (!machines.length) return null;
  const states = machines.map(({ id }) => statuses[id]?.state);
  const title = states.includes("online")
    ? "Files"
    : states.every((state) => state === "offline")
      ? machines.length === 1
        ? `Files (${machines[0]?.name} is offline)`
        : "Files (all machines are offline)"
      : states.includes("checking")
        ? "Files (connecting…)"
        : "Files";
  return (
    <IconButton
      size="toolbar"
      icon={<FolderOpenIcon size={16} aria-hidden="true" />}
      aria-label="Toggle files"
      title={title}
      aria-expanded={pressed}
      onClick={(event) => {
        event.currentTarget.focus();
        toggle(FILES_TARGET);
      }}
    />
  );
}

export function registerRemoteFiles(ctx: Context) {
  function Panel(props: PanelProps) {
    usePanelTabTitle("Files", tabIcon);
    return <RemoteFilesPanel {...props} relay={ctx.relay} />;
  }

  ctx.panels.register({
    id: "files",
    title: "Files",
    matches: () => false,
    channelPlacement: "tab",
    channelLauncher: Launcher,
    component: Panel,
  });
}
