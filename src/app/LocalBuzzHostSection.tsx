import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  type LocalBuzzHostController,
  type LocalBuzzHostPhase,
  type LocalBuzzHostSnapshot,
  type LocalHostStatus,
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
import { AlertDialog } from "../shared/design-system/ui/AlertDialog";
import { Badge } from "../shared/design-system/ui/Badge";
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
      status.running ? "Running" : "Stopped",
      status.sourceRevision
        ? `from source (${status.sourceRevision})`
        : "from source",
      "Set up outside Buzz, so Buzz doesn't start or stop it.",
    ].join(" · ");
  if (!snapshot.enabled)
    return "Run your agents here in the background, so they keep running after Buzz closes.";
  if (!status) return BUSY_LABELS.checking ?? "";
  if (!status.running) return "Stopped";
  return ["Running", status.version && `v${status.version}`]
    .filter(Boolean)
    .join(" · ");
}

/** Whether other devices can connect, in plain words. Iroh is the main way
 * in; Tailscale Serve only adds an extra address (see Connection details). */
function reachableSubtitle(status: LocalHostStatus): string {
  if (status.irohNodeId)
    return "Yes. Your other computers running Buzz connect to it directly, wherever they are.";
  if (status.running) return "Getting ready…";
  return "Not while buzz-host is stopped.";
}

function tailscaleSubtitle(status: LocalHostStatus): string {
  if (status.tailscaleServeActive && status.publicGuestUrl)
    return `On · ${status.publicGuestUrl}`;
  if (!status.tailscaleAvailable)
    return "Install Tailscale to use this. Not needed for direct connections.";
  return "Adds a private address that only devices on your Tailscale network can use. Not needed for direct connections.";
}

function shortId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 12)}…` : id;
}

/** Asks before hosting starts or stops here: turning it on installs a
 * background service, and turning it off stops the agents on this computer. */
export function HostingConfirmDialog({
  turning,
  onCancel,
  onConfirm,
}: {
  turning: "on" | "off";
  onCancel(): void;
  onConfirm(): void;
}) {
  const on = turning === "on";
  return (
    <AlertDialog
      title={
        on
          ? "Run agents on this computer?"
          : "Stop running agents on this computer?"
      }
      description={
        on
          ? "Buzz downloads buzz-host (about 65 MB) and runs it in the background, so agents here keep running after Buzz closes. When it's ready, choose This computer in Run on when you create an agent."
          : "Agents on this computer stop, including any reply in progress, until you turn this on again. Their settings are kept."
      }
      onClose={onCancel}
      actions={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant={on ? "primary" : "destructive"} onClick={onConfirm}>
            {on ? "Turn on" : "Turn off"}
          </Button>
        </>
      }
    />
  );
}

/** "This computer" on the Machines page: runs a Buzz-managed buzz-host here,
 * or shows one deployed with deploy.sh. Renders nothing outside the desktop
 * app. */
export function LocalBuzzHostSection({
  controller = localBuzzHost(),
  title = "This computer",
  subtitle = "Agents can also run on the computer you're using now.",
  compact = false,
}: {
  controller?: LocalBuzzHostController;
  title?: string;
  /** Empty for none. */
  subtitle?: string;
  /** Rows without icons, for a narrow panel. */
  compact?: boolean;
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
  // Turning hosting on installs a background service; turning it off stops
  // the agents here. Both say so first.
  const [asking, setAsking] = useState<"on" | "off" | null>(null);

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

  const showDetails =
    (enabled || external) && Boolean(status) && status?.installKind !== "none";
  const accordionItems = [
    ...(status && showDetails
      ? [
          {
            value: "connection-details",
            title: "Connection details",
            triggerLabel: "Connection details",
            content: (
              <div className="grid gap-1">
                {portable ? (
                  <SwitchPreferenceRow
                    label="Also publish on your Tailscale network"
                    description={tailscaleSubtitle(status)}
                    checked={status.tailscaleServeActive}
                    disabled={
                      busy ||
                      snapshot.tailscalePending ||
                      (!status.tailscaleAvailable &&
                        !status.tailscaleServeActive)
                    }
                    onCheckedChange={(next) =>
                      void controller.setTailscaleServe(next)
                    }
                  />
                ) : (
                  <PreferenceRow
                    title="Tailscale network address"
                    subtitle={`${
                      status.tailscaleServeActive && status.publicGuestUrl
                        ? status.publicGuestUrl
                        : "Not published"
                    } · set up outside Buzz`}
                  />
                )}
                <PreferenceRow
                  title="Direct connection (Iroh)"
                  subtitle={
                    status.irohNodeId
                      ? `Node ID ${shortId(status.irohNodeId)}`
                      : "Not started"
                  }
                />
                <PreferenceRow
                  title="Local address"
                  subtitle={[
                    status.loopbackUrl,
                    snapshot.attested && "attested",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                />
                <PreferenceRow
                  title="Installed"
                  subtitle={
                    external
                      ? `From a source checkout with deploy.sh${status.sourceRevision ? ` · ${status.sourceRevision}` : ""}`
                      : `Release bundle managed by Buzz${status.version ? ` · v${status.version}` : ""}`
                  }
                />
              </div>
            ),
          },
        ]
      : []),
    ...(enabled && !external
      ? [
          {
            value: "release-folder",
            title: "Install from local folder",
            triggerLabel: "Install from local folder",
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
                      onChange={(event) => setReleaseDir(event.target.value)}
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
        ]
      : []),
  ];

  const confirmHosting = (next: boolean) => {
    setAsking(null);
    void controller.setEnabled(next);
  };

  return (
    <section className="grid gap-3">
      {asking && (
        <HostingConfirmDialog
          turning={asking}
          onCancel={() => setAsking(null)}
          onConfirm={() => confirmHosting(asking === "on")}
        />
      )}
      <InlineHeader title={title} subtitle={subtitle || undefined} />
      <SettingsGroup>
        {external ? (
          // Buzz never starts or stops a deploy.sh host, so a switch here
          // would only show this profile's preference, not whether it runs.
          <PreferenceRow
            icon={
              compact ? undefined : <MonitorIcon size={20} aria-hidden="true" />
            }
            title="Run agents on this computer"
            subtitle={hostSubtitle(snapshot)}
            trailing={
              running ? (
                <Badge tone="success">Running</Badge>
              ) : (
                <Badge>Stopped</Badge>
              )
            }
          />
        ) : (
          <SwitchPreferenceRow
            icon={
              compact ? undefined : <MonitorIcon size={20} aria-hidden="true" />
            }
            label="Run agents on this computer"
            description={hostSubtitle(snapshot)}
            checked={enabled}
            disabled={busy || unsupported}
            onCheckedChange={(next) => {
              if (next ? !status || status.installKind === "none" : running)
                setAsking(next ? "on" : "off");
              else void controller.setEnabled(next);
            }}
          />
        )}
        <SettingsGroupExpand open={showDetails}>
          {status && (
            <>
              {portable && running && (
                <PreferenceRow
                  icon={
                    compact ? undefined : (
                      <ArrowsClockwiseIcon size={20} aria-hidden="true" />
                    )
                  }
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
              <PreferenceRow
                icon={
                  compact ? undefined : (
                    <GlobeIcon size={20} aria-hidden="true" />
                  )
                }
                title="Reachable from your other devices"
                subtitle={reachableSubtitle(status)}
                trailing={
                  status.irohNodeId ? (
                    <Badge tone="success">Ready</Badge>
                  ) : undefined
                }
              />
              {portable && (
                <PreferenceRow
                  icon={
                    compact ? undefined : (
                      <CopyIcon size={20} aria-hidden="true" />
                    )
                  }
                  title="Pairing link"
                  subtitle={
                    copyError ??
                    "Connect another computer or phone to this computer with one paste."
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
        {accordionItems.length > 0 && (
          <Accordion variant="settings" keepMounted items={accordionItems} />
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
