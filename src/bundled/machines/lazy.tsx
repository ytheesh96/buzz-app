// The Machines page and its dialogs, loaded on first use.
import type { ComponentProps } from "react";
import type {
  MachineEditorDialog as EditorDialog,
  SelfHostedSetUp as SetUp,
} from "../../app/RemoteMachinesSettings";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { LoadFailed, lazyComponent } from "../../shared/lazy-component";
import type { MachinesPage as Page } from "./MachinesPage";

export const MachinesPage = lazyComponent<ComponentProps<typeof Page>>(() =>
  import("./MachinesPage").then((module) => module.MachinesPage),
);

export const SelfHostedSetUp = lazyComponent<ComponentProps<typeof SetUp>>(() =>
  import("../../app/RemoteMachinesSettings").then(
    (module) => module.SelfHostedSetUp,
  ),
);

export const MachineEditorDialog = lazyComponent<
  ComponentProps<typeof EditorDialog>
>(
  () =>
    import("../../app/RemoteMachinesSettings").then(
      (module) => module.MachineEditorDialog,
    ),
  {
    inline: false,
    failed: (retry, { machine, onClose }) => (
      <Dialog
        open
        size="compact"
        title={machine ? `Edit ${machine.name}` : "Add machine"}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <LoadFailed retry={retry} />
      </Dialog>
    ),
  },
);
