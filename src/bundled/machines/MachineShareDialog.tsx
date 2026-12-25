// Share a machine: who may run their own sandboxed agents on it. Laid out
// like an agent's Share access (search to add people, the people list); the
// Self-hosted type's `machineSharing` reads and writes it. Sharing is always
// sandboxed: there are no roles and no host access to grant here.
import { useEffect, useRef, useState } from "react";
import type { RemoteMachine } from "../../features/agents/remote-machines";
import type { RelaySession } from "../../features/relay/session";
import { avatarMedia } from "../../shared/avatar-source";
import { writeClipboardText } from "../../shared/clipboard";
import { CopyLabel, useCopyFeedback } from "../../shared/CopyFeedback";
import { DotsThreeIcon, LinkIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Field } from "../../shared/design-system/ui/Field";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { SearchField } from "../../shared/design-system/ui/SearchField";
import { Switch } from "../../shared/design-system/ui/Switch";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { searchable } from "../../shared/search-debounce";
import { useProfiles } from "../agents/AgentShareAccess";
import styles from "../channels/ChannelMembersDialog.module.css";
import { useMemberSearch } from "../channels/useMemberSearch";
import type {
  MachineInviteResult,
  MachineShareLimits,
  MachineSharePerson,
  MachineSharing,
  MachineSharingState,
} from "./machine-services";

export const DEFAULT_LIMITS: MachineShareLimits = Object.freeze({
  maxAgents: 2,
  maxConcurrency: 2,
  allowedRuntimes: [],
  allowSandboxDesktop: true,
});

const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** The line under a person's name: "Hasn't accepted yet", "2 agents", … */
export function personStatus(person: MachineSharePerson): string {
  if (person.state === "pending") return "Hasn't accepted yet";
  if (person.state === "link") return "Not used yet";
  return person.agentCount === 1 ? "1 agent" : `${person.agentCount} agents`;
}

/** A whole number from 1 to `max`. The field may be empty while typing; it
 * shows the number in use again when left. */
function LimitField({
  label,
  max,
  value,
  disabled,
  onChange,
}: {
  label: string;
  max: number;
  value: number;
  disabled: boolean | undefined;
  onChange(next: number): void;
}) {
  const [typed, setTyped] = useState<string>();
  return (
    <Field label={label}>
      <Input
        type="number"
        min={1}
        max={max}
        value={typed ?? String(value)}
        disabled={disabled}
        onChange={(event) => {
          const raw = event.target.value;
          setTyped(raw);
          if (raw.trim())
            onChange(Math.min(max, Math.max(1, Math.round(Number(raw) || 1))));
        }}
        onBlur={() => setTyped(undefined)}
      />
    </Field>
  );
}

/** Max agents, parallel chats, runtimes and the sandboxed desktop for one person. */
export function LimitsEditor({
  value,
  runtimes,
  disabled,
  onChange,
}: {
  value: MachineShareLimits;
  runtimes: MachineSharingState["runtimes"];
  disabled?: boolean;
  onChange(next: MachineShareLimits): void;
}) {
  const picked = value.allowedRuntimes.length
    ? value.allowedRuntimes
    : runtimes.map((r) => r.id);
  return (
    <div className="grid gap-3">
      <div className="grid grid-cols-2 gap-3">
        <LimitField
          label="Max agents"
          max={20}
          value={value.maxAgents}
          disabled={disabled}
          onChange={(maxAgents) => onChange({ ...value, maxAgents })}
        />
        <LimitField
          label="Max parallel chats"
          max={8}
          value={value.maxConcurrency}
          disabled={disabled}
          onChange={(maxConcurrency) => onChange({ ...value, maxConcurrency })}
        />
      </div>
      {runtimes.length > 0 && (
        <fieldset className="m-0 grid gap-2 border-0 p-0">
          <legend className="mb-1 text-body-sm">Runtimes</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {runtimes.map((runtime) => (
              <Checkbox
                key={runtime.id}
                size="sm"
                label={runtime.title}
                disabled={disabled}
                checked={picked.includes(runtime.id)}
                onCheckedChange={(checked) => {
                  const next = checked
                    ? [...picked, runtime.id]
                    : picked.filter((id) => id !== runtime.id);
                  // At least one runtime stays on.
                  if (next.length)
                    onChange({ ...value, allowedRuntimes: next });
                }}
              />
            ))}
          </div>
        </fieldset>
      )}
      <Switch
        label="Sandboxed desktop (their agents get a desktop with their files)"
        checked={value.allowSandboxDesktop}
        disabled={disabled}
        onCheckedChange={(checked) =>
          onChange({ ...value, allowSandboxDesktop: checked })
        }
      />
    </div>
  );
}

/** A "Limits" disclosure around the editor, closed by default. */
function LimitsDisclosure(props: Parameters<typeof LimitsEditor>[0]) {
  const [open, setOpen] = useState(false);
  return (
    <div className="grid gap-3">
      <div className="justify-self-start">
        <Button
          size="sm"
          variant="subtle"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? "Hide limits" : "Limits"}
        </Button>
      </div>
      {open && <LimitsEditor {...props} />}
    </div>
  );
}

type Editing =
  | Readonly<{ kind: "invite"; pubkey: string; name: string; picture?: string }>
  | Readonly<{ kind: "limits"; person: MachineSharePerson }>;

export function MachineShareDialog({
  machine,
  sharing,
  session,
  viewer,
  trigger,
  onClose,
}: {
  machine: RemoteMachine;
  sharing: MachineSharing;
  session: RelaySession;
  viewer: string;
  trigger?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<MachineSharingState>();
  const [loadError, setLoadError] = useState("");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Editing>();
  const [limits, setLimits] = useState<MachineShareLimits>(DEFAULT_LIMITS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // Invites made here whose message failed to send, by the person's id.
  const [unsent, setUnsent] = useState<
    ReadonlyMap<string, MachineInviteResult>
  >(new Map());
  const input = useRef<HTMLElement>(null);
  const link = useCopyFeedback({ reportsRefusal: true });

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision re-reads after a change.
  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    sharing.read(machine, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setState(next);
      },
      (reason: unknown) => {
        if (!controller.signal.aborted) setLoadError(message(reason));
      },
    );
    return () => controller.abort();
  }, [machine, sharing, revision]);

  const people = state?.people ?? [];
  const runtimes = state?.runtimes ?? [];
  const me = viewer.toLowerCase();
  const shared = new Set(
    people.flatMap((p) => (p.pubkey ? [p.pubkey.toLowerCase()] : [])),
  );
  const profiles = useProfiles(session, [
    me,
    ...people.flatMap((p) => (p.pubkey ? [p.pubkey] : [])),
  ]);
  const search = useMemberSearch(session, query, !!state && !busy && !editing);
  const results = searchable(query)
    ? search.people.filter(
        (person) =>
          !person.isAgent &&
          person.pubkey !== me &&
          !shared.has(person.pubkey.toLowerCase()),
      )
    : [];
  const name = (pubkey: string | null, fallback: string) =>
    (pubkey && profiles.get(pubkey)?.name) ||
    fallback ||
    (pubkey ? (abbreviatedPublicKey(pubkey) ?? pubkey) : "Someone");

  const run = async (work: () => Promise<string | undefined>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const done = await work();
      setEditing(undefined);
      if (done) setNotice(done);
      setRevision((r) => r + 1);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  };

  const sentTo = (label: string) =>
    `Invite sent to ${label}. They'll get an Accept & Connect prompt in Buzz.`;

  const invite = (pubkey: string, label: string) =>
    run(async () => {
      const result = await sharing.invite(machine, {
        pubkey,
        name: label,
        limits,
        invitedBy: me,
      });
      if (result.sent) return sentTo(label);
      const failed = result.dmError ?? "Sending the invite failed.";
      const { id } = result;
      if (!id) throw new Error(failed);
      // The invite exists: list the person, with the ways to deliver it.
      setUnsent((known) => new Map(known).set(id, result));
      setError(failed);
      return undefined;
    });

  const sendAgain = (id: string, label: string) =>
    run(async () => {
      await unsent.get(id)?.sendAgain?.();
      setUnsent((known) => {
        const next = new Map(known);
        next.delete(id);
        return next;
      });
      return sentTo(label);
    });

  const copyLink = () =>
    link.copy(async () => {
      setError("");
      const created = await sharing.createLink(machine, {
        limits: DEFAULT_LIMITS,
        invitedBy: me,
      });
      await writeClipboardText(created.inviteUrl);
      setRevision((r) => r + 1);
    });

  const personRow = (
    key: string,
    label: string,
    picture: string | undefined,
    detail: string | undefined,
    trailing: React.ReactNode,
  ) => (
    <li key={key} className={styles.member}>
      <div className={styles.profile}>
        <div className={styles.staticProfile}>
          <Avatar
            alt=""
            fallback={label}
            src={avatarMedia(picture, session.media)}
            size="default"
            shape="circle"
          />
          <span className="grid min-w-0">
            <span className="truncate text-body-sm">{label}</span>
            {detail && (
              <span className="truncate text-caption text-subtle">
                {detail}
              </span>
            )}
          </span>
        </div>
      </div>
      <div className={`${styles.memberActions} items-center gap-2 pe-2`}>
        {trailing}
      </div>
    </li>
  );

  const editor =
    editing &&
    (editing.kind === "invite" ? (
      <section
        aria-label={`Invite ${editing.name}`}
        className="grid gap-3 px-3 pb-3"
      >
        <ul aria-label="Person to invite">
          {personRow(
            editing.pubkey,
            editing.name,
            editing.picture,
            "Gets an Accept & Connect prompt in a DM. Their agents run in a sandbox.",
            null,
          )}
        </ul>
        <LimitsDisclosure
          value={limits}
          runtimes={runtimes}
          disabled={busy}
          onChange={setLimits}
        />
        <div className="flex gap-2">
          <Button disabled={busy} onClick={() => setEditing(undefined)}>
            Cancel
          </Button>
          <Button
            variant="prominent"
            loading={busy}
            disabled={state?.invitable === false}
            onClick={() => void invite(editing.pubkey, editing.name)}
          >
            Send invite
          </Button>
        </div>
      </section>
    ) : (
      <section aria-label="Change limits" className="grid gap-3 px-3 pb-3">
        <p className="m-0 text-body-sm">
          Limits for {name(editing.person.pubkey, editing.person.label)}
        </p>
        <LimitsEditor
          value={limits}
          runtimes={runtimes}
          disabled={busy}
          onChange={setLimits}
        />
        <p className="m-0 text-caption text-subtle">
          Saving reconnects them so the new limits apply.
        </p>
        <div className="flex gap-2">
          <Button disabled={busy} onClick={() => setEditing(undefined)}>
            Cancel
          </Button>
          <Button
            variant="prominent"
            loading={busy}
            onClick={() =>
              void run(async () => {
                await sharing.update(machine, editing.person.id, limits);
                return undefined;
              })
            }
          >
            Save limits
          </Button>
        </div>
      </section>
    ));

  return (
    <Dialog
      open
      title={`Invite to ${machine.name}`}
      description="People you add run their own agents here, each in a sandbox with its own desktop. They never see your files or your agents."
      // The list scrolls inside a fixed frame: it has no height of its own.
      height="stable"
      bodyLayout="flex"
      footerGap="compact"
      preventClose={busy}
      finalFocus={trigger}
      initialFocus={input}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      leadingActions={
        state?.invitable ? (
          <>
            <Button
              size="sm"
              variant="subtle"
              focusableWhenDisabled
              disabled={link.pending || busy}
              onClick={() => void copyLink()}
            >
              <CopyLabel
                label="Copy invite link"
                icon={<LinkIcon size={16} aria-hidden="true" />}
                copied={link.copied}
                failed={link.failed}
              />
            </Button>
            {link.status}
          </>
        ) : undefined
      }
      actions={
        <Button variant="prominent" disabled={busy} onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className={styles.layout}>
        {/* A form gets the search field's room. */}
        {!editing && (
          <div className={styles.searchControls}>
            <div className={styles.memberSearch}>
              <SearchField
                inputRef={input}
                label="Search people"
                placeholder="Add people"
                value={query}
                disabled={!state || busy}
                onValueChange={setQuery}
              />
            </div>
          </div>
        )}
        {(loadError || error || notice) && (
          <div className={styles.feedback}>
            <p
              role={loadError || error ? "alert" : "status"}
              className={`m-0 text-body-sm ${loadError || error ? "text-danger" : "text-subtle"}`}
            >
              {loadError || error || notice}
            </p>
            {loadError && (
              <Button
                size="sm"
                variant="subtle"
                onClick={() => setRevision((r) => r + 1)}
              >
                Retry
              </Button>
            )}
          </div>
        )}
        {state?.invitable === false && (
          <p className={`${styles.listNote} text-caption text-subtle`}>
            Friends can't reach this machine yet. It needs a public address,
            which is set up on the machine itself.
          </p>
        )}
        <div className={`${styles.memberList} buzz-thin-scrollbar`}>
          {editor ? (
            editor
          ) : searchable(query) ? (
            <section aria-label="Search results">
              <h3
                className={`${styles.groupHeading} pb-2 text-caption text-subtle`}
              >
                People
              </h3>
              {search.loading && !results.length ? (
                <p className={`${styles.listNote} text-body-sm text-subtle`}>
                  Searching…
                </p>
              ) : !results.length ? (
                <p className={`${styles.listNote} text-body-sm text-subtle`}>
                  {search.error ?? "No one matches."}
                </p>
              ) : (
                <ul aria-label="People to add">
                  {results.map((person) =>
                    personRow(
                      person.pubkey,
                      person.name,
                      person.picture,
                      undefined,
                      <Button
                        size="sm"
                        variant="subtle"
                        aria-label={`Add ${person.name}`}
                        onClick={() => {
                          setLimits(DEFAULT_LIMITS);
                          setEditing({
                            kind: "invite",
                            pubkey: person.pubkey,
                            name: person.name,
                            ...(person.picture
                              ? { picture: person.picture }
                              : {}),
                          });
                          setQuery("");
                        }}
                      >
                        Add
                      </Button>,
                    ),
                  )}
                </ul>
              )}
            </section>
          ) : !state ? (
            !loadError && (
              <p className={`${styles.listNote} text-body-sm text-subtle`}>
                Loading…
              </p>
            )
          ) : (
            <section aria-label="People" className={styles.memberGroup}>
              <h3
                className={`${styles.groupHeading} pb-2 text-caption text-subtle`}
              >
                People · {people.length + 1}
              </h3>
              <ul aria-label="People with access">
                {personRow(
                  me,
                  `${name(me, "")} (you)`,
                  profiles.get(me)?.picture,
                  undefined,
                  <span className="text-body-sm text-subtle">Owner</span>,
                )}
                {people.map((person) => {
                  const label = name(person.pubkey, person.label);
                  return personRow(
                    person.id,
                    label,
                    person.pubkey
                      ? profiles.get(person.pubkey)?.picture
                      : undefined,
                    unsent.has(person.id)
                      ? "Invite not sent"
                      : personStatus(person),
                    <MenuRoot>
                      <MenuTrigger
                        render={
                          <IconButton
                            aria-label={`Actions for ${label}`}
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            icon={<DotsThreeIcon aria-hidden="true" />}
                          />
                        }
                      />
                      <MenuPopup align="end">
                        {unsent.get(person.id)?.sendAgain && (
                          <MenuItem
                            onClick={() => void sendAgain(person.id, label)}
                          >
                            Send again
                          </MenuItem>
                        )}
                        {unsent.get(person.id)?.inviteUrl && (
                          <MenuItem
                            onClick={() =>
                              void run(async () => {
                                await writeClipboardText(
                                  unsent.get(person.id)?.inviteUrl ?? "",
                                );
                                return "Link copied.";
                              })
                            }
                          >
                            Copy link
                          </MenuItem>
                        )}
                        <MenuItem
                          onClick={() => {
                            setLimits(person.limits);
                            setEditing({ kind: "limits", person });
                          }}
                        >
                          Change limits
                        </MenuItem>
                        <MenuItem
                          tone="danger"
                          onClick={() =>
                            void run(async () => {
                              await sharing.remove(machine, person.id);
                              return `${label} no longer has access to ${machine.name}.`;
                            })
                          }
                        >
                          Remove
                        </MenuItem>
                      </MenuPopup>
                    </MenuRoot>,
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      </div>
    </Dialog>
  );
}
