// A machine whose buzz-host is too old to set Claude up: its version with
// Buzz's own Update button, or what to do when Buzz can't update it.
import type { RemoteMachine } from "../../features/agents/remote-machines";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { useMachineServices } from "../machines/machine-services";
import {
  canOfferUpdate,
  updateLine,
  useMachineUpdate,
} from "../machines/machine-update";
import { MachineVersionRow } from "../machines/MachineUpdate";

/** The rows alone, for a window or a group of its own. */
export function UpdateMachineRow({ machine }: { machine: RemoteMachine }) {
  const { client } = useMachineServices();
  const update = useMachineUpdate(machine.id, client, true);
  const known = update?.info && client;
  return known &&
    (!update.info?.managed || canOfferUpdate(update) || updateLine(update)) ? (
    <MachineVersionRow
      machineId={machine.id}
      machineName={machine.name}
      update={update}
      client={client}
    />
  ) : (
    <PreferenceRow
      title="Version"
      subtitle={
        known
          ? "The newest version is installed, and it can't set Claude up yet."
          : "Update Buzz's background program on that computer, then come back here."
      }
    />
  );
}

export const UpdateMachineRows = ({ machine }: { machine: RemoteMachine }) => (
  <SettingsGroup>
    <UpdateMachineRow machine={machine} />
  </SettingsGroup>
);
