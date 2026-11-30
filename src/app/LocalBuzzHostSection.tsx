import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  type LocalBuzzHostController,
  type LocalBuzzHostPhase,
  type LocalBuzzHostSnapshot,
  localBuzzHost,
} from "../features/agents/local-buzz-host";
import { writeClipboardSecret } from "../shared/clipboard";
import {
  ArrowsClockwiseIcon,
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  MonitorIcon,
} from "../shared/design-system/icons";
import { Accordion } from "../shared/design-system/ui/Accordion";
import { Button } from "../shared/design-system/ui/Button";
import { Field } from "../shared/design-system/ui/Field";
import { FieldButton } from "../shared/design-system/ui/FieldButton";
import { InlineHeader } from "../shared/design-system/ui/Header";
import { Input } from "../shared/design-system/ui/Input";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import {
  SettingsGroup,
  SettingsGroupExpand,
} from "../shared/design-system/ui/SettingsGroup";
import { SwitchPreferenceRow } from "../shared/design-system/ui/SwitchPreferenceRow";

const BUSY_LABELS: Partial<Record<LocalBuzzHostPhase, string>> = {
  checking: "Checking this computer…",
  downloading: "Downloading buzz-host…",
  verifying: "Verifying the download…",
  installing: "Installing buzz-host…",
  starting: "Starting the background service…",
  adopting: "Connecting…",
  restarting: "Restarting…",
  stopping: "Stopping…",
};

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function hostSubtitle(snapshot: LocalBuzzHostSnapshot): string {
  const { status, phase, download } = snapshot;
  if (phase === "unsupported")
    return (
      status?.unsupportedReason ??
      snapshot.note ??
      "Available on Linux (x64, arm64) and Apple Silicon Macs."
    );
  if (phase === "downloading" && download) {
    const total = download.totalBytes;
    return total && total > 0
      ? `Downloading buzz-host · ${Math.min(100, Math.round((download.downloadedBytes / total) * 100))}% (${megabytes(download.downloadedBytes)} of ${megabytes(total)})`
      : `Downloading buzz-host · ${megabytes(download.downloadedBytes)}`;
  }
  const busy = BUSY_LABELS[phase];
  if (busy) return busy;
  if (status?.installKind === "external")
    return [
      `buzz-host deployed with deploy.sh is ${status.running ? "running" : "stopped"} here`,
      status.version && `v${status.version}`,
      "Buzz connects to it but never restarts or stops it.",
    ]
      .filter(Boolean)
      .join(" · ");
  if (!snapshot.enabled)
    return "Run buzz-host here as a background service, so agents keep running after Buzz closes.";
  if (!status) return BUSY_LABELS.checking ?? "";
  if (!status.running) return "Stopped";
  return [
    "Running",
    status.version && `v${status.version}`,
    status.url,
    snapshot.attested && "attested",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "Host on this computer" in the Self-hosted machines dialog: runs a
 * Buzz-managed buzz-host here, or shows one deployed with deploy.sh. Renders
 * nothing outside the desktop app. */
export function LocalBuzzHostSection({
  controller = localBuzzHost(),
}: {
  controller?: LocalBuzzHostController;
}) {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  const [releaseDir, setReleaseDir] = useState("");
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [pairPending, setPairPending] = useState(false);

  // Passive: reads the state, never installs or starts anything.
  useEffect(() => {
    if (controller.snapshot().desktop) void controller.refresh();
  }, [controller]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  if (!snapshot.desktop) return null;

  const { status, enabled } = snapshot;
  const busy = snapshot.phase in BUSY_LABELS;
  const unsupported = snapshot.phase === "unsupported";
  const external = status?.installKind === "external";
  const portable = status?.installKind === "portable";
  const running = Boolean(status?.running);
  const folder = releaseDir.trim();

  const copyPairingLink = async () => {
    setPairPending(true);
    setCopyError(null);
    try {
      const pair = await controller.getPairingLink();
      await writeClipboardSecret(pair.pairingUrl);
      setCopied(true);
    } catch (error) {
      setCopyError(error instanceof Error ? error.message : String(error));
    } finally {
      setPairPending(false);
    }
  };

  const pickReleaseFolder = async () => {
    try {
      const picked = await invoke<string | null>("workspace_pick_folder", {
        title: "Choose a buzz-host release folder",
        start: folder || undefined,
      });
      if (picked) setReleaseDir(picked);
    } catch {
      // Cancelled or unavailable.
    }
  };

  return (
    <section className="grid gap-3">
      <InlineHeader title="This computer" />
      <SettingsGroup>
        <SwitchPreferenceRow
          icon={<MonitorIcon size={20} aria-hidden="true" />}
          label="Host on this computer"
          description={hostSubtitle(snapshot)}
          checked={enabled}
          disabled={busy || unsupported}
          onCheckedChange={(next) => void controller.setEnabled(next)}
        />
        <SettingsGroupExpand
          open={
            (enabled || external) &&
            Boolean(status) &&
            status?.installKind !== "none"
          }
        >
          {status && (
            <>
              {portable && running && (
                <PreferenceRow
                  icon={<ArrowsClockwiseIcon size={20} aria-hidden="true" />}
                  title="Restart service"
                  subtitle="Restart buzz-host on this computer."
                  trailing={
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void controller.restart()}
                    >
                      Restart
                    </Button>
                  }
                />
              )}
              <SwitchPreferenceRow
                icon={<GlobeIcon size={20} aria-hidden="true" />}
                label="Reachable from other devices"
                description={[
                  external
                    ? "Tailscale Serve is managed outside Buzz"
                    : !status.tailscaleAvailable && !status.tailscaleServeActive
                      ? "Install Tailscale to publish this host on your tailnet"
                      : status.tailscaleServeActive && status.publicGuestUrl
                        ? `Tailscale Serve at ${status.publicGuestUrl}`
                        : "Tailscale Serve publishes this host on your tailnet over HTTPS",
                  status.irohNodeId
                    ? "Iroh direct connection ready"
                    : running
                      ? "Iroh starting…"
                      : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                checked={status.tailscaleServeActive}
                disabled={
                  busy ||
                  snapshot.tailscalePending ||
                  !portable ||
                  (!status.tailscaleAvailable && !status.tailscaleServeActive)
                }
                onCheckedChange={(next) =>
                  void controller.setTailscaleServe(next)
                }
              />
              {portable && (
                <PreferenceRow
                  icon={<CopyIcon size={20} aria-hidden="true" />}
                  title="Pairing link"
                  subtitle={
                    copyError ??
                    "Connect another computer or phone to this host with one paste."
                  }
                  trailing={
                    <Button
                      size="sm"
                      disabled={busy || pairPending || !running}
                      onClick={() => void copyPairingLink()}
                    >
                      {copied ? (
                        <>
                          <CheckIcon size={16} aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        "Copy pairing link"
                      )}
                    </Button>
                  }
                />
              )}
            </>
          )}
        </SettingsGroupExpand>
        {enabled && !external && (
          <Accordion
            variant="settings"
            keepMounted
            items={[
              {
                value: "release-folder",
                title: "Install from local folder",
                content: (
                  <div className="grid gap-3">
                    <Field
                      label="Release folder"
                      description="A folder with buzz-host-<target>.tar.gz and SHA256SUMS, for offline or pre-release installs."
                    >
                      <div className="flex items-center gap-2">
                        <Input
                          value={releaseDir}
                          placeholder="~/Downloads/buzz-host-release"
                          disabled={busy}
                          onChange={(event) =>
                            setReleaseDir(event.target.value)
                          }
                        />
                        <FieldButton
                          dropdown={false}
                          disabled={busy}
                          onClick={() => void pickReleaseFolder()}
                        >
                          Choose…
                        </FieldButton>
                      </div>
                    </Field>
                    <div>
                      <Button
                        size="sm"
                        disabled={busy || !folder}
                        onClick={() =>
                          void controller.start({ releaseDir: folder })
                        }
                      >
                        Install from folder
                      </Button>
                    </div>
                    {snapshot.logs.length > 0 && (
                      <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words text-code text-secondary">
                        {snapshot.logs.join("\n")}
                      </pre>
                    )}
                  </div>
                ),
              },
            ]}
          />
        )}
      </SettingsGroup>
      {snapshot.error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 text-body-sm text-danger"
        >
          <span className="min-w-0 break-words">{snapshot.error}</span>
          {enabled && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void controller.start(folder ? { releaseDir: folder } : {})
              }
            >
              Retry
            </Button>
          )}
        </div>
      ) : (
        snapshot.note &&
        !external &&
        !unsupported && (
          <p role="status" className="m-0 text-body-sm text-secondary">
            {snapshot.note}
          </p>
        )
      )}
    </section>
  );
}
