// Share access for one of the owner's running agents: whom it answers. The
// dialog follows a chat's Share access (search to add people, General access,
// the people list); the agent's type reads and writes the choice.
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  Agent,
  AgentShareAccess,
  AgentShareAccessState,
} from "../../features/agents/service";
import type { Profile } from "../../features/relay/contracts";
import { selectProfiles } from "../../features/relay/profile-selection";
import type { RelaySession } from "../../features/relay/session";
import { avatarMedia } from "../../shared/avatar-source";
import {
  DotsThreeIcon,
  GlobeIcon,
  LockIcon,
  ShareIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { SearchField } from "../../shared/design-system/ui/SearchField";
import { Select } from "../../shared/design-system/ui/Select";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { searchable } from "../../shared/search-debounce";
import styles from "../channels/ChannelMembersDialog.module.css";
import { useMemberSearch } from "../channels/useMemberSearch";

type Access = AgentShareAccessState["access"];
type Draft = Readonly<{ access: Access; people: readonly string[] }>;

const ACCESS_OPTIONS = [
  {
    value: "people",
    label: "Private",
    description: "Only you and the people you add can talk to it.",
    leading: <LockIcon size={20} />,
  },
  {
    value: "anyone",
    label: "Community",
    description: "Anyone in the community can talk to it.",
    leading: <GlobeIcon size={20} />,
  },
];

const same = (a: Draft, b: Draft) =>
  a.access === b.access &&
  [...a.people].sort().join() === [...b.people].sort().join();

/** Profiles for these pubkeys, kept while new ones load. */
export function useProfiles(session: RelaySession, ids: readonly string[]) {
  const key = [...new Set(ids)].sort().join(":");
  const last = useRef<ReadonlyMap<string, Profile>>(undefined);
  const selection = useMemo(
    () =>
      selectProfiles(session.profiles, key ? key.split(":") : [], {
        previous: last.current,
      }),
    [session, key],
  );
  useEffect(() => {
    if (key)
      void session.profiles
        .ensure(key.split(":"), "background")
        .catch(() => {});
  }, [session, key]);
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  last.current = profiles;
  return profiles;
}

/** Share, beside the agent's profile actions, opening its Share access. */
export function AgentShareButton({
  agent,
  share,
  session,
  viewer,
  variant,
}: {
  agent: Agent;
  share: AgentShareAccess;
  session: RelaySession;
  viewer: string;
  variant: "glass" | "subtle" | "glass-ghost";
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <IconButton
        ref={trigger}
        aria-label="Who can talk to it"
        title="Who can talk to it"
        variant={variant}
        size="sm"
        icon={<ShareIcon aria-hidden="true" />}
        onClick={() => setOpen(true)}
      />
      {open && (
        <AgentShareAccessDialog
          agent={agent}
          share={share}
          session={session}
          viewer={viewer}
          trigger={trigger}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function AgentShareAccessDialog({
  agent,
  share,
  session,
  viewer,
  trigger,
  onClose,
}: {
  agent: Agent;
  share: AgentShareAccess;
  session: RelaySession;
  viewer: string;
  trigger?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<AgentShareAccessState>();
  const [loadError, setLoadError] = useState("");
  const [draft, setDraft] = useState<Draft>({ access: "people", people: [] });
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry bumps revision to read again.
  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    share.read(agent, controller.signal).then(
      (state) => {
        if (controller.signal.aborted) return;
        setLoaded(state);
        setDraft({ access: state.access, people: state.people });
      },
      (reason: unknown) => {
        if (!controller.signal.aborted)
          setLoadError(
            reason instanceof Error ? reason.message : String(reason),
          );
      },
    );
    return () => controller.abort();
  }, [agent, share, revision]);

  const owner = (agent.owner || viewer).toLowerCase();
  const skip = new Set([owner, viewer.toLowerCase(), agent.pubkey]);
  const people = draft.people.filter((pubkey) => !skip.has(pubkey));
  const profiles = useProfiles(session, [owner, ...people]);
  const search = useMemberSearch(session, query, !!loaded && !saving);
  const results = searchable(query)
    ? search.people.filter(
        (person) => !skip.has(person.pubkey) && !people.includes(person.pubkey),
      )
    : [];
  const dirty = !!loaded && !same(draft, loaded);
  const name = (pubkey: string, fallback?: string) =>
    profiles.get(pubkey)?.name ??
    fallback ??
    abbreviatedPublicKey(pubkey) ??
    pubkey;

  const save = async () => {
    if (!dirty) return onClose();
    setSaving(true);
    setError("");
    try {
      await share.write(agent, { access: draft.access, people });
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setSaving(false);
    }
  };

  const personRow = (
    pubkey: string,
    label: string,
    picture: string | undefined,
    trailing: React.ReactNode,
  ) => (
    <li key={pubkey} className={styles.member}>
      <div className={styles.profile}>
        <div className={styles.staticProfile}>
          <Avatar
            alt=""
            fallback={label}
            src={avatarMedia(picture, session.media)}
            size="default"
            shape="circle"
          />
          <span className="min-w-0 truncate text-body-sm">{label}</span>
        </div>
      </div>
      <div className={`${styles.memberActions} items-center gap-2 pe-2`}>
        {trailing}
      </div>
    </li>
  );

  return (
    <Dialog
      open
      title="Who can talk to it"
      description={agent.name}
      height="stable"
      bodyLayout="flex"
      footerGap="compact"
      preventClose={saving}
      finalFocus={trigger}
      initialFocus={input}
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      leadingActions={
        dirty && share.saveNote ? (
          <span className="text-caption text-subtle">{share.saveNote}</span>
        ) : undefined
      }
      actions={
        <Button
          variant="prominent"
          loading={saving}
          disabled={!loaded}
          onClick={() => void save()}
        >
          {dirty ? "Save" : "Done"}
        </Button>
      }
    >
      <div className={styles.layout}>
        <div className={styles.searchControls}>
          <div className={styles.memberSearch}>
            <SearchField
              inputRef={input}
              label="Search people"
              placeholder="Add people"
              value={query}
              disabled={!loaded || saving}
              onValueChange={setQuery}
            />
          </div>
        </div>
        {(loadError || error) && (
          <div className={styles.feedback}>
            <p role="alert" className="m-0 text-body-sm text-danger">
              {loadError || error}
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
        <div className={`${styles.memberList} buzz-thin-scrollbar`}>
          {searchable(query) ? (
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
                      <Button
                        size="sm"
                        variant="subtle"
                        aria-label={`Add ${person.name}`}
                        onClick={() => {
                          setDraft((d) => ({
                            access: d.access,
                            people: [...d.people, person.pubkey],
                          }));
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
          ) : !loaded ? (
            !loadError && (
              <p className={`${styles.listNote} text-body-sm text-subtle`}>
                Loading access…
              </p>
            )
          ) : (
            <>
              <section
                aria-label="General access"
                className={styles.generalAccess}
              >
                <h3
                  className={`${styles.groupHeading} pb-2 text-caption text-subtle`}
                >
                  General
                </h3>
                <div className={styles.accessControl}>
                  <div className={styles.accessIdentity}>
                    <span className={styles.accessIcon} aria-hidden="true">
                      <Avatar
                        alt=""
                        fallback=""
                        fallbackContent={
                          draft.access === "anyone" ? (
                            <GlobeIcon size={24} />
                          ) : (
                            <LockIcon size={24} />
                          )
                        }
                        shape="squircle"
                      />
                    </span>
                    <div className={styles.accessSummary}>
                      <p className="text-body-sm">
                        {draft.access === "anyone"
                          ? "Anyone in the community"
                          : people.length
                            ? "Only people you add"
                            : "Only you"}
                      </p>
                      <p className="text-caption text-subtle">
                        {draft.access === "anyone"
                          ? "Every member can talk to it."
                          : people.length
                            ? "You and the people below can talk to it."
                            : "Add people to let them talk to it."}
                      </p>
                    </div>
                  </div>
                  <div className={styles.accessAudience}>
                    <Select
                      variant="compact"
                      align="end"
                      size="sm"
                      label="General access"
                      value={draft.access}
                      disabled={saving}
                      groups={[{ label: "", options: ACCESS_OPTIONS }]}
                      onValueChange={(value) =>
                        setDraft((d) => ({
                          access: value === "anyone" ? "anyone" : "people",
                          people: d.people,
                        }))
                      }
                    />
                  </div>
                </div>
              </section>
              <section aria-label="People" className={styles.memberGroup}>
                <h3
                  className={`${styles.groupHeading} pb-2 text-caption text-subtle`}
                >
                  People · {people.length + 1}
                </h3>
                <ul aria-label="People with access">
                  {personRow(
                    owner,
                    owner === viewer.toLowerCase()
                      ? `${name(owner)} (you)`
                      : name(owner),
                    profiles.get(owner)?.picture,
                    <span className="text-body-sm text-subtle">Owner</span>,
                  )}
                  {people.map((pubkey) =>
                    personRow(
                      pubkey,
                      name(pubkey),
                      profiles.get(pubkey)?.picture,
                      <>
                        <span className="text-body-sm text-subtle">
                          Can talk
                        </span>
                        <MenuRoot>
                          <MenuTrigger
                            render={
                              <IconButton
                                aria-label={`Actions for ${name(pubkey)}`}
                                variant="ghost"
                                size="sm"
                                disabled={saving}
                                icon={<DotsThreeIcon aria-hidden="true" />}
                              />
                            }
                          />
                          <MenuPopup align="end">
                            <MenuItem
                              tone="danger"
                              onClick={() =>
                                setDraft((d) => ({
                                  access: d.access,
                                  people: d.people.filter((k) => k !== pubkey),
                                }))
                              }
                            >
                              Remove
                            </MenuItem>
                          </MenuPopup>
                        </MenuRoot>
                      </>,
                    ),
                  )}
                </ul>
              </section>
              {loaded.notice && (
                <p className={`${styles.listNote} text-caption text-subtle`}>
                  {loaded.notice}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
