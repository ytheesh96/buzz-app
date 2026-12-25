// A machine whose buzz-host is too old to set Claude up: its version with
// Buzz's own Update button, or what to do when Buzz can't update it.
import { useEffect, useRef, useState } from "react";
import type { RemoteMachine } from "../../features/agents/remote-machines";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { useMachineServices } from "../machines/machine-services";
import {
  canOfferUpdate,
  lookForMachineUpdate,
  startMachineUpdate,
  updateLine,
  useMachineUpdate,
  versionLabel,
} from "../machines/machine-update";
import { MachineVersionRow } from "../machines/MachineUpdate";

/** An updated machine says what it can do within seconds. */
const SAYS_WITHIN_MS = 20_000;

type Props = {
  machine: RemoteMachine;
  /** Update as soon as a newer version is found: that was asked for already. */
  start?: boolean | undefined;
};

/** The rows alone, for a window or a group of its own. */
export function UpdateMachineRow({ machine, start = false }: Props) {
  const { client } = useMachineServices();
  // It asks for the newest version once a day by itself, so ask now: this one
  // may have come out since.
  const [look, setLook] = useState<"looking" | "waiting" | "looked" | "failed">(
    "looking",
  );
  const looking = look === "looking" || look === "waiting";
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Try again looks again.
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    setLook("looking");
    void lookForMachineUpdate(
      client,
      machine.id,
      controller.signal,
      undefined,
      () => setLook("waiting"),
    ).then((looked) => {
      if (!controller.signal.aborted) setLook(looked ? "looked" : "failed");
    });
    return () => controller.abort();
  }, [client, machine.id, attempt]);
  const update = useMachineUpdate(machine.id, client, true);
  const offered = canOfferUpdate(update);

  const started = useRef(false);
  // Newer than the version an earlier update here ended with.
  const newer =
    update?.phase === "done" && update.info?.latest !== update.target;
  const go =
    start && !looking && offered && (update?.phase === "idle" || newer);
  useEffect(() => {
    if (!go || !client || started.current) return;
    started.current = true;
    void startMachineUpdate(client, machine.id);
  }, [go, client, machine.id]);

  // Updated, and still shown here: the new version is too old as well.
  const done = update?.phase === "done";
  const [still, setStill] = useState(false);
  useEffect(() => {
    setStill(false);
    if (!done) return;
    const timer = setTimeout(() => setStill(true), SAYS_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [done]);

  if (
    client &&
    update?.info &&
    (!update.info.managed || offered || (updateLine(update) && !still))
  )
    return (
      <>
        <MachineVersionRow
          machineId={machine.id}
          machineName={machine.name}
          update={update}
          client={client}
        />
        {update.phase === "failed" && !offered && (
          <PreferenceRow
            title="It still runs the version from before"
            trailing={
              <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
                Check again
              </Button>
            }
          />
        )}
      </>
    );
  const newest = look === "looked" && update?.info?.latest;
  const installed = versionLabel(update?.info?.installed);
  return (
    <PreferenceRow
      title={installed ? `Version ${installed.slice(1)}` : "Version"}
      subtitle={
        !client || (!looking && !update?.info)
          ? "Update Buzz's background program on that computer, then come back here."
          : looking
            ? look === "waiting"
              ? "Looking again within a minute. This version can't do it sooner."
              : "Looking for a new version…"
            : newest
              ? "This is the newest version, and it can't set Claude up yet. Buzz can update it here once a new one is out."
              : "Couldn't look for a new version. Check the internet connection, then try again."
      }
      trailing={
        client && (
          <Button
            size="sm"
            loading={looking}
            onClick={() => setAttempt((n) => n + 1)}
          >
            {newest ? "Check again" : "Try again"}
          </Button>
        )
      }
    />
  );
}

export const UpdateMachineRows = (props: Props) => (
  <SettingsGroup>
    <UpdateMachineRow {...props} />
  </SettingsGroup>
);
