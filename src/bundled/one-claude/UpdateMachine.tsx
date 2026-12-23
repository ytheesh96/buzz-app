// A machine whose buzz-host is too old to set Claude up: its version with
// Buzz's own Update button, or what to do when Buzz can't update it.
import { useEffect, useState } from "react";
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
  // It asks for the newest version once a day by itself, so ask now: this one
  // may have come out since.
  const [checkedAt, setCheckedAt] = useState<number>();
  useEffect(() => {
    if (!client) return;
    let current = true;
    const done = () => {
      if (current) setCheckedAt(Date.now());
    };
    client
      .call(
        "host.update.status",
        { refresh: true },
        { machineId: machine.id, timeoutMs: 45_000 },
      )
      .then(done, done);
    return () => {
      current = false;
    };
  }, [client, machine.id]);
  const update = useMachineUpdate(machine.id, client, true, checkedAt);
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
        client && checkedAt === undefined
          ? "Checking for an update…"
          : known && update.info?.latest
            ? "The newest version is installed, and it can't set Claude up yet."
            : known
              ? "Couldn't check for an update. Check its internet connection, then try again."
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
