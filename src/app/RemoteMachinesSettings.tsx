import {
  type ClipboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { resolveMachineWebSocketCandidates } from "../features/agents/iroh-tunnel";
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
import { Button } from "../shared/design-system/ui/Button";
import { Dialog } from "../shared/design-system/ui/Dialog";
import { Field } from "../shared/design-system/ui/Field";
import { InlineHeader } from "../shared/design-system/ui/Header";
import { Input } from "../shared/design-system/ui/Input";

function hasIrohRoute(machine: RemoteMachine | undefined): boolean {
  return Boolean(machine?.routes.some((route) => route.type === "iroh"));
}

/** The add/edit header's supporting text. */
function formSubtitle(machine: RemoteMachine | undefined): string {
  if (machine && hasIrohRoute(machine) && !primaryWssUrl(machine))
    return "This machine connects over Iroh. Optionally add a wss:// fallback URL or update its access token.";
  return "Paste the pairing link from your machine, or type its server address.";
}

/** The add/edit machine fields and actions. Actions render into the
 * surrounding dialog's footer through ProviderDialogActions. */
export function MachineEditorForm({
  machine,
  pairing,
  urlInputRef,
  onCancel,
  onSaved,
  onPendingChange,
}: {
  machine?: RemoteMachine | undefined;
  pairing?: MachinePairing | undefined;
  urlInputRef: RefObject<HTMLInputElement | null>;
  onCancel(): void;
  onSaved(machine: RemoteMachine): void;
  onPendingChange?: ((pending: boolean) => void) | undefined;
}) {
  const editing = Boolean(machine);
  const irohOnlyCapable = hasIrohRoute(machine);
  const [rawUrl, setRawUrl] = useState(
    machine ? primaryWssUrl(machine) : (pairing?.url ?? ""),
  );
  const [name, setName] = useState(machine?.name ?? pairing?.name ?? "");
  const [token, setToken] = useState(machine?.token ?? pairing?.token ?? "");
  // A token that arrived with a pairing link, or that is already saved, is
  // shown as detected instead of as a field to retype.
  const [tokenDetected, setTokenDetected] = useState(
    Boolean(machine?.token ?? pairing?.token),
  );
  const [urlError, setUrlError] = useState<string | undefined>();
  const [submitError, setSubmitError] = useState("");
  const [probeFailed, setProbeFailed] = useState(false);
  const [pending, setPendingState] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const formId = useId();

  useEffect(() => () => abortRef.current?.abort(), []);

  const setPending = (next: boolean) => {
    setPendingState(next);
    onPendingChange?.(next);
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
    setToken(parsed.token);
    setTokenDetected(true);
    clearErrors();
    return true;
  };

  const handleUrlPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    if (splitPairingLink(event.clipboardData.getData("text")))
      event.preventDefault();
  };

  const parsedPreview = parseMachineInput(rawUrl);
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
    const saved = machine
      ? updateRemoteMachine(machine.id, fields)
      : existingDiscovered
        ? updateRemoteMachine(existingDiscovered.id, {
            ...fields,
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
        ...(cleanUrl ? { url: cleanUrl, allowLoopbackTunnel: false } : {}),
      });
    }
    void refreshRemoteMachine(saved.id);
    onSaved(saved);
  };

  const save = async ({ skipCheck = false }: { skipCheck?: boolean } = {}) => {
    if (pending) return;
    const trimmedUrl = rawUrl.trim();
    let cleanUrl = "";
    let cleanToken = token.trim();
    if (trimmedUrl || !irohOnlyCapable) {
      const parsed = parseMachineInput(rawUrl);
      if (parsed.error) {
        setUrlError(parsed.error);
        urlInputRef.current?.focus();
        return;
      }
      cleanUrl = parsed.url;
      cleanToken = (parsed.token ?? token).trim();
      if (machine && isInsecureDowngrade(primaryWssUrl(machine), cleanUrl)) {
        setUrlError(
          "This machine was paired over wss://, so Buzz won't switch it to ws://. Add this computer as a separate machine instead.",
        );
        urlInputRef.current?.focus();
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
            "Iroh tunnel is unavailable in this environment. Add a wss:// fallback URL or click Save anyway.",
          );
        }
        probe = await probeRemoteMachine({
          url: candidate.url,
          token: cleanToken,
          allowLoopbackTunnel: candidate.routeType === "iroh",
          signal: controller.signal,
        });
      } else {
        throw new Error("Enter a server URL.");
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
        <Field
          label="Pairing link or server address"
          optional={irohOnlyCapable}
          description={
            irohOnlyCapable
              ? "Optional backup address. This machine already connects directly."
              : "Paste the link from your machine, or type its wss:// address. For buzz-host on this computer, ws://127.0.0.1:<port> also works."
          }
          error={urlError}
        >
          <Input
            ref={urlInputRef}
            placeholder="wss://host.example.org/_buzz-host"
            value={rawUrl}
            disabled={pending}
            onPaste={handleUrlPaste}
            onBlur={(event) => splitPairingLink(event.currentTarget.value)}
            onChange={(event) => {
              setRawUrl(event.target.value);
              clearErrors();
            }}
          />
        </Field>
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
        {tokenDetected && token.trim() ? (
          <div className="flex items-center justify-between gap-3">
            <p className="m-0 text-body-sm text-secondary">
              Access token detected
            </p>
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
                setSubmitError("");
                setProbeFailed(false);
              }}
            />
          </Field>
        )}
        {pairing && !editing && (
          <p className="m-0 text-body-sm text-secondary">
            Opened from a pairing link. Check the address, then connect to save
            this machine.
          </p>
        )}
        {submitError && (
          <p role="alert" className="m-0 text-body-sm text-danger">
            {submitError}
          </p>
        )}
      </form>
      <ProviderDialogActions>
        <Button disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        {probeFailed && (
          <Button
            disabled={pending}
            onClick={() => void save({ skipCheck: true })}
          >
            Save anyway
          </Button>
        )}
        <Button type="submit" form={formId} variant="primary" loading={pending}>
          {editing ? "Save" : "Connect and save"}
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
}: {
  machine?: RemoteMachine | undefined;
  /** A `buzz://pair` link's prefill for Add machine. */
  pairing?: MachinePairing | undefined;
  onClose(): void;
  onSaved?: ((machine: RemoteMachine) => void) | undefined;
}) {
  const [open, setOpen] = useState(true);
  const [pending, setPending] = useState(false);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) setOpen(false);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClose();
      }}
      title={machine ? `Edit ${machine.name}` : "Add machine"}
      description={formSubtitle(machine)}
      size="compact"
      initialFocus={urlInputRef}
      preventClose={pending}
      actions={<div ref={setFooter} className="contents" />}
    >
      <ProviderDialogFooter value={footer}>
        <MachineEditorForm
          machine={machine}
          pairing={pairing}
          urlInputRef={urlInputRef}
          onPendingChange={setPending}
          onCancel={() => setOpen(false)}
          onSaved={(saved) => {
            onSaved?.(saved);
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
