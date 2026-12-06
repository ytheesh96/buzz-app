// The Machines page's release update UI (buzz-host #51): a line plus an Update
// button for a machine, a Version row, and the page's Update button for every
// machine with a release ready. State and wire calls live in machine-update.ts.
import type { RemoteMachine } from "../../features/agents/remote-machines";
import { DownloadIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import type { MachineClient } from "./machine-services";
import {
  canOfferUpdate,
  isUpdating,
  type MachineUpdate,
  startMachineUpdate,
  updateLine,
  useMachineUpdates,
  versionLabel,
} from "./machine-update";

function UpdateButton({
  machineId,
  machineName,
  update,
  client,
}: {
  machineId: string;
  machineName: string;
  update: MachineUpdate;
  client: MachineClient;
}) {
  const busy = isUpdating(update);
  return (
    <Button
      size="sm"
      variant={busy ? "subtle" : "prominent"}
      loading={busy}
      aria-label={`Update ${machineName}`}
      onClick={() => void startMachineUpdate(client, machineId)}
    >
      {busy ? "Updating…" : update.phase === "failed" ? "Try again" : "Update"}
    </Button>
  );
}

const lineTone = (update: MachineUpdate) =>
  update.phase === "failed" ? "text-danger" : "text-subtle";

/** The card's update line and button; nothing when there is no update to show. */
export function MachineCardUpdate({
  machineId,
  machineName,
  update,
  client,
}: {
  machineId: string;
  machineName: string;
  update: MachineUpdate | undefined;
  client: MachineClient | undefined;
}) {
  const line = updateLine(update);
  if (!update || !client || !line) return null;
  return (
    <div className="flex items-center gap-2">
      <span
        role={update.phase === "failed" ? "alert" : "status"}
        className={`min-w-0 flex-1 text-caption ${lineTone(update)}`}
      >
        {line}
      </span>
      {canOfferUpdate(update) && (
        <UpdateButton
          machineId={machineId}
          machineName={machineName}
          update={update}
          client={client}
        />
      )}
    </div>
  );
}

/** The detail page's Version row (owner machines that report update status). */
export function MachineVersionRow({
  machineId,
  machineName,
  update,
  client,
}: {
  machineId: string;
  machineName: string;
  update: MachineUpdate | undefined;
  client: MachineClient | undefined;
}) {
  const info = update?.info;
  if (!update || !info || !client) return null;
  if (!info.managed) {
    return (
      <PreferenceRow
        title="Version"
        subtitle={`${info.installed ? `${versionLabel(info.installed)} · ` : ""}Not a release install, so it updates outside Buzz.`}
      />
    );
  }
  const line = updateLine(update);
  return (
    <PreferenceRow
      title="Version"
      subtitle={versionLabel(info.installed) || "Unknown"}
      feedback={
        line ? (
          <p
            role={update.phase === "failed" ? "alert" : "status"}
            className={`m-0 text-body-sm ${lineTone(update)}`}
          >
            {line}
          </p>
        ) : undefined
      }
      trailing={
        canOfferUpdate(update) ? (
          <UpdateButton
            machineId={machineId}
            machineName={machineName}
            update={update}
            client={client}
          />
        ) : undefined
      }
    />
  );
}

/** The app's Update button, for machines with a release update ready. */
export function MachinesUpdateAction({
  machines,
  client,
}: {
  machines: readonly RemoteMachine[];
  client: MachineClient | undefined;
}) {
  const updates = useMachineUpdates();
  const ready = machines.flatMap((machine) => {
    const update = updates.get(machine.id);
    return machine.role !== "guest" && update && canOfferUpdate(update)
      ? [{ machine, update }]
      : [];
  });
  if (!client || !ready.length) return null;
  const updating = ready.every(({ update }) => isUpdating(update));
  const [first] = ready;
  const label =
    ready.length === 1 && first
      ? `${updating ? "Updating" : "Update ready for"} ${first.machine.name} (${versionLabel(first.update.info?.installed)} → ${versionLabel(first.update.target ?? first.update.info?.latest)})`
      : `${updating ? "Updating" : "Updates ready for"} ${ready.map(({ machine }) => machine.name).join(", ")}`;
  return (
    <Button
      type="button"
      size="sm"
      variant="prominent"
      aria-label={label}
      title={label}
      loading={updating}
      onClick={() => {
        for (const { machine, update } of ready)
          if (!isUpdating(update)) void startMachineUpdate(client, machine.id);
      }}
    >
      <DownloadIcon size={16} />
      {ready.length === 1 ? "Update" : `Update ${ready.length} machines`}
    </Button>
  );
}
