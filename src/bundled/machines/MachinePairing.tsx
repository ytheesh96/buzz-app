// "Add device" in a machine's Your devices section: a QR code and a link
// for the owner's new device, the code both screens show, a name, and Codes
// match; and "Send to a person" beside it. The pairing state and wire calls
// live in machine-pairing.ts and person-pairing-send.ts.
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { PairingDigits } from "../../features/communities/DevicePairingPrompt";
import { readRoster } from "../../features/communities/roster";
import type { RelaySession } from "../../features/relay/session";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { useProfiles } from "../agents/AgentShareAccess";
import { avatarMedia } from "../../shared/avatar-source";
import { writeClipboardText } from "../../shared/clipboard";
import { CopyLabel, useCopyFeedback } from "../../shared/CopyFeedback";
import { CheckIcon, XIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import { Select } from "../../shared/design-system/ui/Select";
import { QrCode, renderQrCode, useQrVariant } from "../../shared/QrCode";
import { MAX_DEVICE_NAME } from "./machine-devices";
import {
  type ClaimedDevice,
  type OwnerPairing,
  type PairingDeps,
  useOwnerPairing,
} from "./machine-pairing";
import type { MachineClient } from "./machine-services";
import { sendPairingToPerson, type SendDeps } from "./person-pairing-send";
import styles from "./MachinesMap.module.css";

export type PairingCommunity = Readonly<{ id: string; name: string }>;

/** Who "Send to a person" can reach: a community's open session. */
export type PersonTarget = Readonly<{
  session: RelaySession;
  /** The community's relay URL. */
  community: string;
  viewer: string;
}>;

type Person = Readonly<{ pubkey: string; name: string }>;

/** A titled card with an X, for a task inside Your devices. */
function PairPanel({
  title,
  testId,
  onClose,
  children,
}: {
  title: string;
  testId: string;
  onClose?: (() => void) | undefined;
  children: ReactNode;
}) {
  return (
    <div className={styles.pairPanel} data-testid={testId}>
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h4 className="m-0 text-label-sm">{title}</h4>
        {onClose && (
          <IconButton
            size="sm"
            variant="ghost"
            aria-label="Close"
            title="Close"
            icon={<XIcon aria-hidden="true" />}
            onClick={onClose}
          />
        )}
      </div>
      {children}
    </div>
  );
}

/** Most members listed at once; typing narrows the list. */
const MAX_LISTED = 40;

/**
 * "Send to a person": lists the community's members (from its member list)
 * and sends the chosen one a private link offer.
 */
export function SendToPerson({
  machineId,
  client,
  target,
  onSent,
  deps,
}: {
  machineId: string;
  client: MachineClient | undefined;
  target: PersonTarget | undefined;
  onSent(person: Person): void;
  deps?: SendDeps | undefined;
}) {
  const [members, setMembers] = useState<readonly string[]>();
  /** Only the community's owner can send: other members' apps ignore it. */
  const [owner, setOwner] = useState<boolean>();
  const [loadError, setLoadError] = useState<string>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const session = target?.session;
  const viewer = target?.viewer.toLowerCase();
  useEffect(() => {
    if (!session) return;
    const abort = new AbortController();
    setMembers(undefined);
    setOwner(undefined);
    setLoadError(undefined);
    readRoster(session, abort.signal).then(
      (list) => {
        if (abort.signal.aborted) return;
        setOwner(
          (list ?? []).some((m) => m.pubkey === viewer && m.role === "owner"),
        );
        setMembers(
          (list ?? []).map((m) => m.pubkey).filter((pk) => pk !== viewer),
        );
      },
      (reason: unknown) => {
        if (!abort.signal.aborted) setLoadError(errorText(reason));
      },
    );
    return () => abort.abort();
  }, [session, viewer]);
  if (!target || !session)
    return (
      <p className="m-0 text-caption text-subtle">
        Open the community in Buzz first: the offer goes to the person in a
        direct message there.
      </p>
    );
  if (owner === false)
    return (
      <p className="m-0 text-caption text-subtle">
        Only the community's owner can send a private link offer.
      </p>
    );
  return (
    <PersonList
      session={session}
      members={members}
      loadError={loadError}
      query={query}
      setQuery={setQuery}
      busy={busy}
      error={error}
      onPick={(person) => {
        if (!client) return setError("This machine isn't connected.");
        setBusy(person.pubkey);
        setError(undefined);
        sendPairingToPerson(
          { machineId, client, session, community: target.community, person },
          deps,
        ).then(
          () => {
            setBusy(undefined);
            onSent(person);
          },
          (reason: unknown) => {
            setBusy(undefined);
            setError(errorText(reason));
          },
        );
      }}
    />
  );
}

/**
 * "Send to a person" in Your devices, apart from Add device (which is for
 * the owner's own new devices): pick the community, then the member.
 */
export function SendPairing({
  machineId,
  client,
  communities,
  preferred,
  person,
  onSent,
  onClose,
  deps,
}: {
  machineId: string;
  client: MachineClient | undefined;
  communities: readonly PairingCommunity[];
  preferred?: string | undefined;
  /** The community session for the chosen community, when open in Buzz. */
  person(community: string): PersonTarget | undefined;
  /** An offer went out: the owner's list shows "Waiting for <name>…". */
  onSent(person: Person): void;
  onClose(): void;
  deps?: SendDeps | undefined;
}) {
  const [community, setCommunity] = useState(
    () => preferred ?? communities[0]?.id ?? "",
  );
  useEffect(() => {
    if (preferred) setCommunity(preferred);
  }, [preferred]);
  return (
    <PairPanel title="Send to a person" testId="send-pairing" onClose={onClose}>
      {!preferred && communities.length > 1 && (
        <Select
          label="Community"
          variant="field"
          value={community}
          groups={[
            {
              label: "",
              options: communities.map((c) => ({ value: c.id, label: c.name })),
            },
          ]}
          onValueChange={setCommunity}
        />
      )}
      <SendToPerson
        machineId={machineId}
        client={client}
        target={community ? person(community) : undefined}
        deps={deps}
        onSent={(who) => {
          onSent(who);
          onClose();
        }}
      />
    </PairPanel>
  );
}

function PersonList({
  session,
  members,
  loadError,
  query,
  setQuery,
  busy,
  error,
  onPick,
}: {
  session: RelaySession;
  members: readonly string[] | undefined;
  loadError: string | undefined;
  query: string;
  setQuery(next: string): void;
  busy: string | undefined;
  error: string | undefined;
  onPick(person: Person): void;
}) {
  const id = useId();
  const profiles = useProfiles(session, members ?? []);
  const people = useMemo(() => {
    const text = query.trim().toLowerCase();
    return (members ?? [])
      .map((pubkey) => ({
        pubkey,
        picture: avatarMedia(profiles.get(pubkey)?.picture, session.media),
        name:
          profiles.get(pubkey)?.name ||
          abbreviatedPublicKey(pubkey) ||
          pubkey.slice(0, 12),
      }))
      .filter((p) => !text || p.name.toLowerCase().includes(text))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_LISTED);
  }, [members, profiles, query, session]);
  return (
    <div className="grid min-w-0 gap-2" data-testid="send-to-person">
      <p className="m-0 text-caption text-subtle">
        They tap Allow in Buzz. There's no code to share.
      </p>
      <label htmlFor={id} className="sr-only">
        Search members
      </label>
      <Input
        id={id}
        controlSize="sm"
        placeholder="Search members"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {loadError ? (
        <p role="alert" className="m-0 text-caption text-danger">
          {`Couldn't load the members. ${loadError}`}
        </p>
      ) : !members ? (
        <p role="status" className="m-0 text-caption text-subtle">
          Loading members…
        </p>
      ) : people.length === 0 ? (
        <p className="m-0 text-caption text-subtle">
          {query.trim() ? "No member matches." : "No other members yet."}
        </p>
      ) : (
        <ul
          aria-label="Community members"
          className="m-0 grid max-h-64 list-none gap-1 overflow-y-auto p-0"
        >
          {people.map((person) => (
            <li
              key={person.pubkey}
              className="flex min-w-0 items-center justify-between gap-2"
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <Avatar
                  src={person.picture}
                  alt=""
                  fallback={person.name}
                  shape="circle"
                  size="compact"
                />
                <span className="truncate text-body-sm" title={person.name}>
                  {person.name}
                </span>
              </span>
              <Button
                size="sm"
                variant="subtle"
                loading={busy === person.pubkey}
                disabled={!!busy}
                aria-label={`Send to ${person.name}`}
                onClick={() => onPick(person)}
              >
                Send
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="m-0 text-caption text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The name field's first value: what the device says it is (type and system). */
export const pairingName = (device: ClaimedDevice) =>
  [...(device.description ?? "").replaceAll("#", " ")]
    .slice(0, MAX_DEVICE_NAME)
    .join("")
    .replace(/\s+/g, " ")
    .trim();

/** Phone pairing's numbered steps, sized for the 304 px inspector. */
function Steps({ phase }: { phase: OwnerPairing["phase"] }) {
  const claimed = phase === "claimed" || phase === "done";
  const done = phase === "done";
  const steps = [
    {
      id: "scan",
      title: "Scan this with the new device, or open the link there",
      complete: claimed,
    },
    {
      id: "verify",
      title: "Check both screens show the same code",
      complete: done,
    },
    { id: "name", title: "Name it, then tap Codes match", complete: done },
  ];
  return (
    <ol aria-label="Pairing steps" className="m-0 grid list-none gap-2 p-0">
      {steps.map((step, index) => (
        <li
          key={step.id}
          className="flex min-w-0 items-start gap-2 text-caption"
        >
          <span
            aria-hidden="true"
            className={`flex size-5 shrink-0 items-center justify-center rounded-full text-caption ${step.complete ? "bg-affordance-success text-success" : "bg-affordance-subtle text-primary"}`}
          >
            {step.complete ? <CheckIcon size={12} /> : index + 1}
          </span>
          <span className="min-w-0">
            {step.title}
            <span className="sr-only">{step.complete ? ", complete" : ""}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function PairingQr({ link }: { link: string }) {
  const variant = useQrVariant();
  const [svg, setSvg] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setSvg(undefined);
    setFailed(false);
    renderQrCode(link, variant).then(
      (next) => live && setSvg(next),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [link, variant]);
  const {
    copied,
    failed: copyFailed,
    copy,
    status,
  } = useCopyFeedback({ reportsRefusal: true });
  return (
    <div className="grid justify-items-center gap-2">
      {svg ? (
        <QrCode svg={svg} alt="Scan this QR code with Buzz on the new device" />
      ) : failed ? (
        <p role="alert" className="m-0 text-center text-body-sm text-subtle">
          Couldn't draw the code. Copy the link instead.
        </p>
      ) : (
        <div className="size-60 max-w-full" aria-hidden="true" />
      )}
      <Button
        size="sm"
        aria-label="Copy link"
        onClick={() => void copy(() => writeClipboardText(link))}
      >
        <CopyLabel label="Copy link" copied={copied} failed={copyFailed} />
      </Button>
      {status}
    </div>
  );
}

function Verify({
  device,
  code,
  onConfirm,
  onCancel,
}: {
  device: ClaimedDevice;
  code: string;
  onConfirm(name: string): Promise<void>;
  onCancel(): void;
}) {
  const [name, setName] = useState(() => pairingName(device));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const id = useId();
  const hint = useId();
  const suggested = pairingName(device);
  // Confirming takes a click on Codes match: the panel switches here by
  // itself when a device opens the link, so nothing is focused and Enter in
  // the name field doesn't confirm.
  const submit = () => {
    setBusy(true);
    setError(undefined);
    onConfirm(name.trim()).catch((e) => {
      setBusy(false);
      setError(errorText(e));
    });
  };
  return (
    <div className="grid min-w-0 gap-2">
      <p className="m-0 text-caption">
        A device opened the link. Check that it shows the same code.
      </p>
      <div aria-live="polite">
        <PairingDigits code={code} />
      </div>
      <label htmlFor={id} className="text-caption text-subtle">
        Name for this device
      </label>
      <Input
        id={id}
        placeholder="Such as Work laptop"
        controlSize="sm"
        maxLength={MAX_DEVICE_NAME}
        value={name}
        aria-describedby={suggested ? hint : undefined}
        onChange={(event) => setName(event.target.value)}
      />
      {suggested && (
        <p id={hint} className="m-0 text-caption text-subtle">
          Filled in from what the device says it is.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="prominent"
          type="button"
          loading={busy}
          onClick={submit}
        >
          Codes match
        </Button>
        <Button size="sm" variant="subtle" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error && (
        <p role="alert" className="m-0 text-caption text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * The Add device panel. Starts right away when there is one community to
 * invite to (or the one already routed through this machine is known), else
 * asks which community first.
 */
export function AddDevice({
  machineId,
  client,
  communities,
  preferred,
  onPaired,
  onClose,
  deps,
}: {
  machineId: string;
  client: MachineClient | undefined;
  /** Communities the new device can join with the link. */
  communities: readonly PairingCommunity[];
  /** The community this machine's private link serves, when known. */
  preferred?: string | undefined;
  onPaired(): void;
  onClose(): void;
  deps?: PairingDeps;
}) {
  const { state, start, confirm, reset } = useOwnerPairing(
    machineId,
    client,
    onPaired,
    deps,
  );
  const [community, setCommunity] = useState(
    () => preferred ?? communities[0]?.id ?? "",
  );
  const single = communities.length === 1 || !!preferred;
  const communityName =
    communities.find((c) => c.id === community)?.name ?? "the community";
  // The community this machine serves can be found after the panel opens.
  useEffect(() => {
    if (preferred && state.phase === "idle") setCommunity(preferred);
  }, [preferred, state.phase]);
  // With one community to invite to, start at once (once).
  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || !single || !community) return;
    autoStarted.current = true;
    void start(community);
  }, [single, community, start]);
  const close = () => {
    void reset();
    onClose();
  };
  return (
    <PairPanel
      title="Add device"
      testId="add-device"
      onClose={state.phase === "done" ? undefined : close}
    >
      {state.phase === "idle" &&
        (communities.length === 0 ? (
          <p className="m-0 text-caption text-subtle">
            Join the community this machine runs first: the link invites the new
            device to it.
          </p>
        ) : (
          <form
            className="grid gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void start(community);
            }}
          >
            <Select
              label="Community the device joins"
              variant="field"
              value={community}
              groups={[
                {
                  label: "",
                  options: communities.map((c) => ({
                    value: c.id,
                    label: c.name,
                  })),
                },
              ]}
              onValueChange={setCommunity}
            />
            <div>
              <Button size="sm" variant="prominent" type="submit">
                Make a link
              </Button>
            </div>
          </form>
        ))}
      {state.phase === "starting" && (
        <p role="status" className="m-0 text-caption text-subtle">
          Making a pairing link…
        </p>
      )}
      {(state.phase === "offer" ||
        state.phase === "claimed" ||
        state.phase === "done") && <Steps phase={state.phase} />}
      {state.phase === "offer" && (
        <>
          <PairingQr link={state.link} />
          <p className="m-0 text-caption text-subtle">
            {`The link works once, for 10 minutes, and also invites the device to ${communityName}. Send it only to the device you're adding.`}
          </p>
        </>
      )}
      {state.phase === "claimed" && (
        <Verify
          key={state.device.nodeId}
          device={state.device}
          code={state.code}
          onConfirm={(name) => confirm(state.device, name)}
          onCancel={close}
        />
      )}
      {state.phase === "done" && (
        <div className="grid gap-2" role="status">
          <p className="m-0 text-caption">
            {`${state.name} was added. It connects over the private link now.`}
          </p>
          <div>
            <Button size="sm" variant="prominent" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      )}
      {(state.phase === "ended" || state.phase === "error") && (
        <div className="grid gap-2">
          <p
            role="alert"
            className={`m-0 text-caption ${state.phase === "error" ? "text-danger" : "text-warning"}`}
          >
            {state.message}
          </p>
          <div>
            <Button size="sm" onClick={() => void start(community)}>
              Start again
            </Button>
          </div>
        </div>
      )}
    </PairPanel>
  );
}
