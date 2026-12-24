import {
  type ClipboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { resolveMachineWebSocketCandidates } from "../features/agents/iroh-tunnel";
import { localBuzzHost } from "../features/agents/local-buzz-host";
import { closeMachineConnections } from "../features/agents/machine-connection";
import type { MachinePairing } from "../features/agents/machine-pairing";
import {
  ProviderDialogActions,
  ProviderDialogFooter,
} from "../features/agents/ProviderDialogActions";
import { attestRemoteMachineDiscovery } from "../features/agents/remote-machine-discovery";
import {
  addRemoteMachine,
  canAdoptToken,
  deriveMachineName,
  findDiscoveredMachineMatch,
  irohEndpointId,
  isInsecureDowngrade,
  parseMachineInput,
  primaryWssUrl,
  probeRemoteMachine,
  type RemoteMachine,
  refreshRemoteMachine,
  updateRemoteMachine,
  useRemoteMachineStatuses,
  useRemoteMachines,
} from "../features/agents/remote-machines";
import { LaptopIcon } from "../shared/design-system/icons";
import { Accordion } from "../shared/design-system/ui/Accordion";
import { Button } from "../shared/design-system/ui/Button";
import { Dialog } from "../shared/design-system/ui/Dialog";
import { Field } from "../shared/design-system/ui/Field";
import { InlineHeader } from "../shared/design-system/ui/Header";
import { Input } from "../shared/design-system/ui/Input";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import { HostingConfirmDialog } from "./LocalBuzzHostSection";

/** Installs buzz-host on another Linux or macOS computer and starts it. */
const BUZZ_HOST_INSTALL_COMMAND =
  "curl -fsSL https://github.com/ytheesh96/buzz-host/releases/latest/download/install.sh | sh -s -- --up";

function hasIrohRoute(machine: RemoteMachine | undefined): boolean {
  return Boolean(machine?.routes.some((route) => route.type === "iroh"));
}

/** The add/edit header's supporting text. */
function formSubtitle(machine: RemoteMachine | undefined): string {
  if (machine && hasIrohRoute(machine) && !primaryWssUrl(machine))
    return "This machine connects over its private link. You can add a backup address or change its access token.";
  if (machine) return "Paste a new pairing link, or change its address.";
  return "Choose a computer to run your agents.";
}

/** Add machine's first path: turn on hosting here instead of pairing.
 * Shown only in the desktop app, while hosting here is off. */
function UseThisComputer({
  disabled,
  onTurnedOn,
}: {
  disabled: boolean;
  onTurnedOn(): void;
}) {
  const controller = localBuzzHost();
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (controller.snapshot().desktop) void controller.refresh();
  }, [controller]);
  if (
    !snapshot.desktop ||
    snapshot.enabled ||
    snapshot.phase === "unsupported" ||
    (snapshot.status && snapshot.status.installKind !== "none")
  )
    return null;
  return (
    <section className="grid gap-2" aria-label="Use this computer">
      <SettingsGroup>
        <PreferenceRow
          icon={<LaptopIcon size={20} aria-hidden="true" />}
          title="Use this computer"
          subtitle="Run agents here. They keep running after Buzz closes."
          trailing={
            <Button
              size="sm"
              variant="primary"
              disabled={disabled}
              onClick={() => setAsking(true)}
            >
              Turn on
            </Button>
          }
        />
      </SettingsGroup>
      {asking && (
        <HostingConfirmDialog
          turning="on"
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            void controller.setEnabled(true);
            onTurnedOn();
          }}
        />
      )}
      <h3 className="m-0 pt-2 text-label-sm text-secondary">
        Or connect another computer
      </h3>
    </section>
  );
}

/** Where a pairing link comes from, for someone who has never made one. */
function PairingLinkHelp() {
  return (
    <Accordion
      variant="form"
      items={[
        {
          value: "pairing-help",
          title: "How do I get a pairing link?",
          triggerLabel: "How do I get a pairing link?",
          content: (
            <div className="grid gap-2 text-body-sm text-secondary">
              <p className="m-0">
                If the other computer runs Buzz, open Machines there, turn on
                hosting for This computer, and choose Copy link next to Pairing
                link.
              </p>
              <p className="m-0">
                Otherwise, run this in a terminal on that computer (Linux or
                macOS). It sets the computer up and prints a pairing link:
              </p>
              <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-surface-inset p-2 text-code">
                {BUZZ_HOST_INSTALL_COMMAND}
              </pre>
              <p className="m-0">
                To print the link again later, run{" "}
                <code className="text-code">buzz-host pair</code> there.
              </p>
            </div>
          ),
        },
      ]}
    />
  );
}

/** The add/edit machine fields and actions. Actions render into the
 * surrounding dialog's footer through ProviderDialogActions. */
export function MachineEditorForm({
  machine,
  pairing,
  urlInputRef,
  onCancel,
  onSaved,
  onUseThisComputer,
  active = true,
}: {
  machine?: RemoteMachine | undefined;
  pairing?: MachinePairing | undefined;
  urlInputRef: RefObject<HTMLInputElement | null>;
  /** False once the surrounding dialog is closing: a check in progress
   * stops and saves nothing. */
  active?: boolean;
  onCancel(): void;
  onSaved(machine: RemoteMachine): void;
  /** Hosting was turned on here instead of adding a machine. */
  onUseThisComputer?: (() => void) | undefined;
}) {
  const editing = Boolean(machine);
  const irohOnlyCapable = hasIrohRoute(machine);
  const [rawUrl, setRawUrl] = useState(
    machine ? primaryWssUrl(machine) : (pairing?.url ?? ""),
  );
  /** Typed under Advanced instead of a link. Only one of the two is filled. */
  const [address, setAddress] = useState("");
  const addressRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(machine?.name ?? pairing?.name ?? "");
  const [token, setToken] = useState(machine?.token ?? pairing?.token ?? "");
  // A token that arrived with a pairing link, or that is already saved, is
  // shown as detected instead of as a field to retype.
  const [tokenDetected, setTokenDetected] = useState(
    Boolean(machine?.token ?? pairing?.token),
  );
  // A pairing link's token belongs to that link's address only.
  const [tokenFromLink, setTokenFromLink] = useState(
    !machine && Boolean(pairing?.token),
  );
  const [advanced, setAdvanced] = useState<string[]>([]);
  const [urlError, setUrlError] = useState<string | undefined>();
  const [submitError, setSubmitError] = useState("");
  const [probeFailed, setProbeFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const formId = useId();

  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    if (!active) abortRef.current?.abort();
  }, [active]);

  /** Stops a check in progress; nothing is saved. */
  const stop = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPending(false);
  };

  const clearErrors = () => {
    setUrlError(undefined);
    setSubmitError("");
    setProbeFailed(false);
  };

  /** Moves a pairing link's #token= into the masked token field. */
  const splitPairingLink = (value: string) => {
    const parsed = parseMachineInput(value);
    if (parsed.error || !parsed.token) return false;
    setRawUrl(parsed.url);
    setAddress("");
    setToken(parsed.token);
    setTokenDetected(true);
    setTokenFromLink(true);
    clearErrors();
    return true;
  };

  /** The address was edited: a link's token must not go to another machine. */
  const addressEdited = () => {
    clearErrors();
    if (!tokenFromLink) return;
    setToken("");
    setTokenDetected(false);
    setTokenFromLink(false);
  };

  const handleUrlPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    if (splitPairingLink(event.clipboardData.getData("text")))
      event.preventDefault();
  };

  const entered = rawUrl.trim() || address.trim();
  const parsedPreview = parseMachineInput(entered);
  const derivedName =
    !parsedPreview.error && parsedPreview.url
      ? deriveMachineName(parsedPreview.url)
      : (machine?.name ?? "");

  const persist = (
    cleanUrl: string,
    cleanToken: string,
    probe?: Awaited<ReturnType<typeof probeRemoteMachine>>,
  ) => {
    const cleanName =
      name.trim() ||
      (cleanUrl ? deriveMachineName(cleanUrl) : machine?.name) ||
      "Remote machine";
    const fields = {
      name: cleanName,
      url: cleanUrl,
      token: cleanToken,
      ...(probe?.machineId ? { machineId: probe.machineId } : {}),
      ...(probe?.platform ? { platform: probe.platform } : {}),
      ...(probe?.host ? { host: probe.host } : {}),
      ...(probe?.role ? { role: probe.role } : {}),
      ...(probe?.runtimes ? { runtimes: probe.runtimes } : {}),
      ...(probe?.capabilities ? { capabilities: probe.capabilities } : {}),
      ...(probe?.publicGuestUrl !== undefined
        ? { publicGuestUrl: probe.publicGuestUrl }
        : {}),
      ...(probe ? { lastSeen: Date.now() } : {}),
    };
    const discoveredMatch = !machine
      ? findDiscoveredMachineMatch({
          ...(probe?.machineId ? { machineId: probe.machineId } : {}),
          url: cleanUrl,
          ...(probe?.publicGuestUrl !== undefined
            ? { publicGuestUrl: probe.publicGuestUrl }
            : {}),
        })
      : undefined;
    // Promote the discovered card in place unless that would move its (guest)
    // token onto a different listener; then it stays a separate card.
    const existingDiscovered =
      discoveredMatch &&
      (cleanToken ||
        !discoveredMatch.token ||
        canAdoptToken(
          { url: cleanUrl, routes: [], token: "" },
          discoveredMatch,
        ))
        ? discoveredMatch
        : undefined;
    // The card keeps the private link that the machine at this address calls
    // its own. If the machine doesn't say, a replaced token doesn't go there;
    // if it couldn't be asked, the link stays.
    const card = machine ?? existingDiscovered;
    const linkKnown =
      !cleanUrl ||
      (card !== undefined &&
        card.token !== "" &&
        (card.token === cleanToken ||
          (!probe && primaryWssUrl(card) === cleanUrl)));
    const links = (card?.routes ?? []).filter(
      (route) =>
        route.type === "iroh" &&
        (cleanUrl && probe?.irohNodeId
          ? irohEndpointId(route.endpointAddr) === probe.irohNodeId
          : linkKnown),
    );
    const moved = {
      ...fields,
      routes: cleanUrl
        ? [...links, { type: "wss" as const, url: cleanUrl }]
        : links,
      reported: undefined,
    };
    // An open connection still expects the machine the card had before. Closed
    // before saving, so that its readers move to the new one.
    if (card) closeMachineConnections(card.id);
    const saved = machine
      ? updateRemoteMachine(machine.id, moved)
      : existingDiscovered
        ? updateRemoteMachine(existingDiscovered.id, {
            ...moved,
            token: cleanToken || existingDiscovered.token,
            source: "manual",
          })
        : addRemoteMachine(fields);
    setPending(false);
    if (!saved) {
      onCancel();
      return;
    }
    if (probe?.role === "admin" && probe.machinePubkey) {
      void attestRemoteMachineDiscovery({
        machine: saved,
        machinePubkey: probe.machinePubkey,
        ...(cleanUrl ? { url: cleanUrl } : {}),
      });
    }
    void refreshRemoteMachine(saved.id);
    onSaved(saved);
  };

  const save = async ({ skipCheck = false }: { skipCheck?: boolean } = {}) => {
    if (pending || !active) return;
    const field = address.trim() ? addressRef : urlInputRef;
    const refuse = (reason: string) => {
      // The address may sit under a closed Advanced, where neither the error
      // nor the field exists yet.
      flushSync(() => {
        setUrlError(reason);
        if (field === addressRef) setAdvanced(["advanced"]);
      });
      field.current?.focus();
    };
    let cleanUrl = "";
    let cleanToken = token.trim();
    if (entered || !irohOnlyCapable) {
      const parsed = parseMachineInput(entered);
      if (parsed.error) {
        refuse(parsed.error);
        return;
      }
      cleanUrl = parsed.url;
      cleanToken = (parsed.token ?? token).trim();
      if (machine && isInsecureDowngrade(primaryWssUrl(machine), cleanUrl)) {
        refuse(
          "This machine was paired over wss://, so Buzz won't switch it to ws://. Add this computer as a separate machine instead.",
        );
        return;
      }
    }
    if (skipCheck) {
      persist(cleanUrl, cleanToken);
      return;
    }
    setPending(true);
    setSubmitError("");
    setProbeFailed(false);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      let probe: Awaited<ReturnType<typeof probeRemoteMachine>>;
      if (cleanUrl) {
        probe = await probeRemoteMachine({
          url: cleanUrl,
          token: cleanToken,
          signal: controller.signal,
        });
      } else if (machine) {
        const candidates = await resolveMachineWebSocketCandidates({
          id: machine.id,
          url: "",
          routes: machine.routes,
          token: cleanToken,
        });
        if (controller.signal.aborted) return;
        const candidate = candidates[0];
        if (!candidate) {
          throw new Error(
            "Buzz can't use this machine's private link from here. Add a backup address or choose Save anyway.",
          );
        }
        probe = await probeRemoteMachine({
          url: candidate.url,
          token: cleanToken,
          allowLoopbackTunnel: candidate.routeType === "iroh",
          signal: controller.signal,
        });
      } else {
        throw new Error("Enter a pairing link or machine address.");
      }
      if (controller.signal.aborted) return;
      persist(cleanUrl, cleanToken, probe);
    } catch (error) {
      if (controller.signal.aborted) return;
      setPending(false);
      setProbeFailed(true);
      setSubmitError(error instanceof Error ? error.message : String(error));
    }
  };

  const linked = tokenFromLink && !!token.trim() && !!rawUrl.trim();
  const tokenField =
    tokenDetected && token.trim() ? (
      <div className="flex items-center justify-between gap-3">
        <p className="m-0 text-body-sm text-secondary">Access token detected</p>
        <Button disabled={pending} onClick={() => setTokenDetected(false)}>
          Change
        </Button>
      </div>
    ) : (
      <Field
        label="Access token"
        optional
        description="Only needed if the machine asks for one. Pasting a pairing link fills it in."
      >
        <Input
          type="password"
          placeholder="Paste access token"
          value={token}
          disabled={pending}
          onChange={(event) => {
            setToken(event.target.value);
            setTokenFromLink(false);
            setSubmitError("");
            setProbeFailed(false);
          }}
        />
      </Field>
    );

  return (
    <>
      <form
        id={formId}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {!editing && !pairing && (
          <UseThisComputer
            disabled={pending}
            onTurnedOn={() => {
              stop();
              (onUseThisComputer ?? onCancel)();
            }}
          />
        )}
        <Field
          label={editing ? "Pairing link or machine address" : "Pairing link"}
          optional={irohOnlyCapable}
          description={
            irohOnlyCapable
              ? "Optional backup address. This machine already has a private link."
              : editing
                ? "Paste a new pairing link, or type the machine's wss:// address."
                : linked
                  ? "Link added. Buzz connects to this address."
                  : "Copy it in Buzz on the other computer."
          }
          error={address.trim() ? undefined : urlError}
        >
          <Input
            ref={urlInputRef}
            placeholder={
              editing
                ? "wss://host.example.org/_buzz-host"
                : "Paste a pairing link"
            }
            value={rawUrl}
            disabled={pending}
            onPaste={handleUrlPaste}
            onBlur={(event) => splitPairingLink(event.currentTarget.value)}
            onChange={(event) => {
              setRawUrl(event.target.value);
              setAddress("");
              addressEdited();
            }}
          />
        </Field>
        {/* What the check is doing, or why it failed, right under the
            address it was for. */}
        {pending && (
          <p role="status" className="m-0 text-body-sm text-secondary">
            Connecting…
          </p>
        )}
        {submitError && (
          <p role="alert" className="m-0 text-body-sm text-danger">
            {submitError}
            {probeFailed && (
              <>
                {" "}
                <Button
                  size="inline"
                  variant="link"
                  onClick={() => void save({ skipCheck: true })}
                >
                  Save anyway
                </Button>
              </>
            )}
          </p>
        )}
        {!editing && !irohOnlyCapable && <PairingLinkHelp />}
        <Field
          label="Machine name"
          optional
          description="Shown in the Run on picker when creating agents."
        >
          <Input
            placeholder={derivedName || "Omarchy or Mac Mini"}
            value={name}
            disabled={pending}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        {editing ? (
          tokenField
        ) : (
          <Accordion
            variant="form"
            value={advanced}
            onValueChange={setAdvanced}
            items={[
              {
                value: "advanced",
                title: "Advanced",
                triggerLabel: "Advanced",
                content: (
                  <div className="grid gap-4">
                    <Field
                      label="Machine address"
                      optional
                      description="Use this instead of a pairing link."
                      error={address.trim() ? urlError : undefined}
                    >
                      <Input
                        ref={addressRef}
                        placeholder="wss://host.example.org/_buzz-host"
                        value={address}
                        disabled={pending}
                        onPaste={handleUrlPaste}
                        onBlur={(event) =>
                          splitPairingLink(event.currentTarget.value)
                        }
                        onChange={(event) => {
                          setAddress(event.target.value);
                          setRawUrl("");
                          addressEdited();
                        }}
                      />
                    </Field>
                    {tokenField}
                  </div>
                ),
              },
            ]}
          />
        )}
        {pairing && !editing && (
          <p className="m-0 text-body-sm text-secondary">
            Opened from a pairing link. Check the address, then choose Add
            machine.
          </p>
        )}
      </form>
      <ProviderDialogActions>
        <Button
          onClick={() => {
            stop();
            onCancel();
          }}
        >
          Cancel
        </Button>
        <Button type="submit" form={formId} variant="primary" loading={pending}>
          {editing ? "Save" : "Add machine"}
        </Button>
      </ProviderDialogActions>
    </>
  );
}

/** Add or edit a machine in its own dialog, for flows outside Settings such
 * as the Create agent Run on picker. */
export function MachineEditorDialog({
  machine,
  pairing,
  onClose,
  onSaved,
  onUseThisComputer,
}: {
  machine?: RemoteMachine | undefined;
  /** A `buzz://pair` link's prefill for Add machine. */
  pairing?: MachinePairing | undefined;
  onClose(): void;
  onSaved?: ((machine: RemoteMachine) => void) | undefined;
  /** Hosting was turned on here instead; the dialog closes. */
  onUseThisComputer?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(true);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      open={open}
      // Closing while it connects stops the check: the form unmounts with
      // the dialog and aborts it, and a late answer saves nothing.
      onOpenChange={(next) => {
        if (!next) setOpen(false);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClose();
      }}
      title={machine ? `Edit ${machine.name}` : "Add machine"}
      description={formSubtitle(machine)}
      size="compact"
      initialFocus={urlInputRef}
      actions={<div ref={setFooter} className="contents" />}
    >
      <ProviderDialogFooter value={footer}>
        <MachineEditorForm
          machine={machine}
          pairing={pairing}
          urlInputRef={urlInputRef}
          active={open}
          onCancel={() => setOpen(false)}
          onSaved={(saved) => {
            onSaved?.(saved);
            setOpen(false);
          }}
          onUseThisComputer={() => {
            onUseThisComputer?.();
            setOpen(false);
          }}
        />
      </ProviderDialogFooter>
    </Dialog>
  );
}

/** The Self-hosted provider dialog's body, where a setup step sends you:
 * Add machine in place when there are none, otherwise a way to the Machines
 * page, which lists, checks, edits and removes them. */
export function SelfHostedSetUp({
  onClose,
  openMachines,
}: {
  onClose(): void;
  /** Opens the Machines page; absent while the page isn't registered. */
  openMachines?: (() => void) | undefined;
}) {
  const machines = useRemoteMachines();
  const statuses = useRemoteMachineStatuses();
  const urlInputRef = useRef<HTMLInputElement>(null);
  const [adding] = useState(() => machines.length === 0);
  useLayoutEffect(() => {
    if (adding) urlInputRef.current?.focus();
  }, [adding]);
  const offline = machines.filter(
    (machine) => statuses[machine.id]?.state === "offline",
  );
  const open = openMachines && (
    <Button
      type="button"
      size="sm"
      onClick={() => {
        onClose();
        openMachines();
      }}
    >
      Open Machines
    </Button>
  );
  if (adding)
    return (
      <div className="grid gap-3">
        <InlineHeader
          title="Add machine"
          subtitle={formSubtitle(undefined)}
          actions={open}
        />
        <MachineEditorForm
          urlInputRef={urlInputRef}
          onCancel={onClose}
          onSaved={onClose}
        />
      </div>
    );
  return (
    <InlineHeader
      title="Machines"
      subtitle={
        offline.length > 0 && offline.length === machines.length
          ? machines.length === 1
            ? `${machines[0]?.name} is offline. Check or fix it on the Machines page.`
            : "None of your machines are reachable. Check or fix them on the Machines page."
          : "Your machines are on the Machines page, where you can add, check and fix them."
      }
      actions={open}
    />
  );
}
