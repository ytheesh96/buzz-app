import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  DotsThreeIcon,
  PlusIcon,
  XIcon,
} from "../../shared/design-system/icons";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { Select } from "../../shared/design-system/ui/Select";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { Switch } from "../../shared/design-system/ui/Switch";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { useAgentSaveState } from "../../features/agents/AgentSaveButton";
import {
  EMPTY_LIST,
  envName,
  isServer,
  KEY,
  MAX_TOOLS,
  type McpInherited,
  type McpList,
  type McpServer,
  type McpStatus,
  type McpTransport,
  mcpFailures,
  mcpStatus,
  mcpToolNames,
  mcpValueNames,
  mcpValues,
  NAME,
  newSlot,
  saveMcp,
  subscribeMcpFailures,
  TOOL,
} from "../../features/agents/mcp-servers";
import type { Agent, Agents, AgentType } from "../../features/agents/service";
import styles from "./AgentEnvironment.module.css";
import { quoteWord, splitCommand } from "./command-line";

/** A value to save, by `envName`. */
export type McpValue = Readonly<{ name: string; value: string }>;

/** Where an agent's list and values live, and how a save reaches them. The
 * default keeps the list in the agent's settings and the values in this
 * device's credential store; an agent that runs elsewhere can keep both
 * where it runs. */
export type McpBackend = Readonly<{
  /** The list, or why it can't be used. */
  status: () => McpStatus;
  /** Each server's latest start failure; the same object while unchanged. */
  failures: () => Readonly<Record<string, string>>;
  subscribeFailures: (listener: () => void) => () => void;
  /** The value names saved for the agent. */
  valueNames: () => Promise<readonly string[]>;
  /** The saved values by `envName`, which an edit copies to the server's
   * new slot. Absent where values never come back. */
  values?: () => Promise<Readonly<Record<string, string>>>;
  /** Where values never come back but the backend copies them itself: an
   * edit passes `save` the slot moves as `carry`, and the backend copies
   * each old slot's saved values to the new one, for the names its server
   * still lists, unless `values` sets them. Without this or `values`, an
   * edited server's saved values aren't kept: the owner enters them again. */
  carriesValues?: boolean;
  /** Saves `next`, staging `values` first (and, with `carriesValues`, the
   * values `carry` moves); nothing saves if they fail. */
  save: (
    next: McpList,
    values: readonly McpValue[],
    carry?: readonly McpCarry[],
  ) => Promise<void>;
  /** Where the values stay, as the subtitle names it: "this device". */
  where: string;
  /** A save reaches the agent's next session, so offer a restart after one. */
  appliesNextSession?: boolean;
  /** Something to tell the owner about the list, shown above it. */
  notice?: string;
  /** The names of a saved server's tools, for the Tools picker. Absent, or
   * failing, the owner types names. */
  toolNames?: (server: McpServer) => Promise<readonly string[]>;
}>;

/** An edited server's move from its old value slot to its new one. */
export type McpCarry = Readonly<{ from: string; to: string }>;

type Props = Readonly<{
  agents?: Pick<Agents, "setMcp" | "currentMcp">;
  agent: Agent;
  capability: NonNullable<AgentType["mcpServers"]>;
  /** Stops the agent's processes, so its next turn starts with the config. */
  restartAgent: () => Promise<void>;
  /** Where the list and values live; the agent's settings and this device
   * when absent. */
  backend?: McpBackend;
}>;

/** The list in the agent's settings, its values in this device's
 * credential store. */
export function localMcpBackend(
  agents: Pick<Agents, "setMcp" | "currentMcp"> | undefined,
  agent: Agent,
): McpBackend {
  return {
    status: () => mcpStatus(agent.config),
    failures: () => mcpFailures(agent.pubkey),
    subscribeFailures: subscribeMcpFailures,
    valueNames: () => mcpValueNames(agent.pubkey),
    values: () => mcpValues(agent.pubkey),
    // The tools its servers reported in a session on this device.
    toolNames: async (server) => mcpToolNames(agent.pubkey)[server.name] ?? [],
    save: (next, values) =>
      saveMcp(
        agent.pubkey,
        next,
        values,
        async (list) => {
          if (!agents?.setMcp) throw new Error("MCP servers can't be set here");
          await agents.setMcp(agent.key, list);
        },
        () => agents?.currentMcp?.(agent.key),
      ),
    where: "this computer",
  };
}

/** Buzz's own tool server, in every harness. */
const BUZZ_TOOLS = "buzz";

type Value = McpValue;
/** The one server open for editing: a saved one to change, or a new one. */
type Draft = {
  replacing?: string;
  name: string;
  transport: McpTransport;
  target: string;
  args: string;
  /** The saved args `args` shows, read back as they are while unedited. */
  savedArgs?: readonly string[];
  keys: string;
  values: Record<string, string>;
  /** Which tools the agent gets: every one, or the `tools` lines' only or
   * all but. */
  toolMode: ToolMode;
  tools: string;
};
type ToolMode = "all" | "allow" | "deny";

const TOOL_MODES: readonly { value: ToolMode; label: string }[] = [
  { value: "all", label: "All tools" },
  { value: "allow", label: "Only these tools" },
  { value: "deny", label: "All but these tools" },
];

/** The server but its `tools`. */
const withoutTools = ({ tools: _, ...rest }: McpServer) => rest;

/** What a row says of its server's `tools`, or "" for every tool. */
export function toolsSummary(s: McpServer) {
  if (!s.tools) return "";
  const names = s.tools.names.join(", ");
  if (s.tools.mode === "allow")
    return names ? `Tools: only ${names}` : "Tools: none";
  return names ? `Tools: all but ${names}` : "";
}

// The environment variables section's tracks, with a column for the switch:
// the name takes the room, Value fits the Saved pill, then on/off and ⋯.
const ROW =
  "grid grid-cols-[minmax(0,1fr)_6.5rem_2.25rem_1.75rem] items-center gap-2 px-3 py-2";

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
const keysOf = (s: McpServer) => (s.transport === "stdio" ? s.env : s.headers);
const targetOf = (s: McpServer) =>
  s.transport === "stdio" ? [s.command, ...s.args].join(" ") : s.url;
const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** The agent's own MCP servers, and those from its harness's own config,
 * each with a switch. By default a change saves with the agent's settings
 * and syncs with them, and values stay on this device; `backend` keeps
 * them elsewhere. */
export function AgentMcpServers({
  agents,
  agent,
  capability,
  restartAgent,
  backend: given,
}: Props) {
  const local = useMemo(() => localMcpBackend(agents, agent), [agents, agent]);
  const backend = given ?? local;
  const check = backend.status();
  const list: McpList = check.ok ? check.list : EMPTY_LIST;
  const [inherited, setInherited] = useState<readonly McpInherited[]>([]);
  const [configNames, setConfigNames] = useState<readonly string[]>([]);
  const failed = useSyncExternalStore(
    backend.subscribeFailures,
    backend.failures,
  );
  // Whether a running process started on a harness config that has changed.
  const [changed, setChanged] = useState(false);
  // Whether a save waits for the agent's next session (appliesNextSession).
  const [unapplied, setUnapplied] = useState(false);
  const [saved, setSaved] = useState<readonly string[]>([]);
  const [draft, setDraft] = useState<Draft | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const restart = useRef<HTMLButtonElement>(null);
  const notify = useToastNotification();
  useAgentSaveState(!!draft, pending || restarting);
  // Each read's results count only while it is the latest of its kind.
  const reads = useRef(0);
  const names = useRef(0);
  const readSaved = useCallback(() => {
    const at = ++names.current;
    void backend.valueNames().then(
      (found) => at === names.current && setSaved(found),
      () => undefined,
    );
  }, [backend]);
  const read = useCallback(() => {
    const at = ++reads.current;
    readSaved();
    if (!capability.inherited) {
      setInherited([]);
      setConfigNames([]);
      setChanged(false);
      return;
    }
    void capability.inherited(agent).then(
      (found) => {
        if (at !== reads.current) return;
        setInherited(found.servers);
        setConfigNames(found.taken ?? []);
        setChanged(!!found.changed);
      },
      () => undefined,
    );
  }, [agent, capability, readSaved]);
  useEffect(() => {
    read();
    // Unmounted, or reading for another agent, no older read lands.
    return () => {
      reads.current++;
      names.current++;
    };
  }, [read]);
  const locked = pending || restarting;
  /** Saves `next`, staging `values` first; nothing publishes if they, or
   * reading what they copy, fail. */
  const save = async (
    next: McpList,
    values: () => Promise<readonly Value[]> = async () => [],
    done = "Saved",
    carry: readonly McpCarry[] = [],
  ) => {
    setPending(true);
    setError(undefined);
    try {
      await backend.save(next, await values(), carry);
      if (backend.appliesNextSession) setUnapplied(true);
      setDraft(undefined);
      readSaved();
      notify(done, "success");
    } catch (reason) {
      setError(message(reason));
      notify("Couldn't save MCP servers", "error");
    } finally {
      setPending(false);
    }
  };
  const taken = new Set(
    [
      BUZZ_TOOLS,
      ...(capability.reserved ?? []),
      ...inherited.map((i) => i.name),
      ...configNames,
      ...list.servers.map((s) => s.name),
    ].map((n) => n.toLowerCase()),
  );
  const serverOf = (d: Draft, slot: string, enabled: boolean): McpServer => {
    // Kept as the owner left it: an edit never drops a server's tools.
    const tools =
      d.toolMode === "all"
        ? {}
        : { tools: { mode: d.toolMode, names: [...new Set(lines(d.tools))] } };
    if (d.transport !== "stdio")
      return {
        name: d.name.trim(),
        enabled,
        slot,
        transport: "http",
        url: d.target.trim(),
        headers: lines(d.keys),
        ...tools,
      };
    const words = splitCommand(d.target) ?? [];
    return {
      name: d.name.trim(),
      enabled,
      slot,
      transport: "stdio",
      command: words[0] ?? "",
      args: [
        ...words.slice(1),
        ...(d.savedArgs && d.args === d.savedArgs.join("\n")
          ? d.savedArgs
          : lines(d.args)),
      ],
      env: lines(d.keys),
      ...tools,
    };
  };
  const problem = (d: Draft) => {
    const name = d.name.trim();
    if (!NAME.test(name)) return "Use letters, numbers, - and _ only";
    // Harnesses key names in any case, so `Buzz` takes `buzz`'s.
    if (
      name.toLowerCase() !== d.replacing?.toLowerCase() &&
      taken.has(name.toLowerCase())
    )
      return "A server already has this name. Choose another.";
    const keys = lines(d.keys);
    if (!keys.every((k) => KEY.test(k)))
      return "Use letters, numbers, ., - and _ in names";
    if (new Set(keys).size !== keys.length) return "A name is listed twice";
    if (d.transport === "stdio" && !splitCommand(d.target))
      return "Close the quote";
    if (d.toolMode !== "all") {
      const tools = lines(d.tools);
      if (!tools.every((t) => TOOL.test(t)))
        return "Use letters, numbers, ., :, /, -, _, * and ? in tool names";
      if (tools.length > MAX_TOOLS) return `List at most ${MAX_TOOLS} tools`;
    }
    if (!isServer(serverOf(d, "0".repeat(16), true)))
      return d.transport === "stdio"
        ? "Enter a command"
        : "Enter an http:// or https:// URL";
    return undefined;
  };
  const submit = async (d: Draft) => {
    const old = list.servers.find((s) => s.name === d.replacing);
    const keys = lines(d.keys);
    const typed = keys.filter((k) => d.values[k]);
    // Which tools it offers is no part of where its values go: a change
    // to them alone keeps the slot.
    const same =
      old &&
      JSON.stringify(withoutTools(serverOf(d, old.slot, old.enabled))) ===
        JSON.stringify(withoutTools(old));
    // An edit that changes anything moves the server to a new slot, so the
    // published list never finds values meant for its old definition. Its
    // saved values follow it: read back and staged again, or, where they
    // never come back, copied by the backend (`carry`).
    const slot =
      same && !typed.length
        ? old.slot
        : newSlot(list.servers.map((s) => s.slot));
    const moved = !!old && slot !== old.slot;
    const carry =
      moved && !backend.values && backend.carriesValues
        ? [{ from: old.slot, to: slot }]
        : [];
    const values = async () => {
      const kept = moved ? await backend.values?.() : undefined;
      return keys.flatMap((key) => {
        const value = d.values[key] || kept?.[envName(old?.slot ?? "", key)];
        return value ? [{ name: envName(slot, key), value }] : [];
      });
    };
    const server = serverOf(d, slot, old?.enabled ?? true);
    await save(
      {
        ...list,
        servers: old
          ? list.servers.map((s) => (s === old ? server : s))
          : [...list.servers, server],
      },
      values,
      undefined,
      carry,
    );
  };
  const toggle = (server: McpServer, enabled: boolean) =>
    save({
      ...list,
      servers: list.servers.map((s) => (s === server ? { ...s, enabled } : s)),
    });
  const toggleInherited = (name: string, enabled: boolean) =>
    save({
      ...list,
      enabledInherited: enabled
        ? [...list.enabledInherited, name]
        : list.enabledInherited.filter((n) => n !== name),
    });
  const remove = (server: McpServer) =>
    save(
      { ...list, servers: list.servers.filter((s) => s !== server) },
      undefined,
      "Removed",
    );
  const unset = (s: McpServer) =>
    keysOf(s).filter((k) => !saved.includes(envName(s.slot, k)));
  const edit = (s?: McpServer): Draft =>
    s
      ? {
          replacing: s.name,
          name: s.name,
          transport: s.transport,
          target: s.transport === "stdio" ? quoteWord(s.command) : s.url,
          args: s.transport === "stdio" ? s.args.join("\n") : "",
          ...(s.transport === "stdio" ? { savedArgs: s.args } : {}),
          keys: keysOf(s).join("\n"),
          values: {},
          toolMode: s.tools?.mode ?? "all",
          tools: s.tools?.names.join("\n") ?? "",
        }
      : {
          name: "",
          transport: capability.transports[0] ?? "stdio",
          target: "",
          args: "",
          keys: "",
          values: {},
          toolMode: "all",
          tools: "",
        };
  const old = draft && list.servers.find((s) => s.name === draft.replacing);
  const editor = (d: Draft) => (
    <form
      key={d.replacing ?? "new"}
      className="flex flex-col gap-2 px-3 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(d);
      }}
    >
      <Input
        aria-label="Server name"
        controlSize="sm"
        placeholder="name"
        value={d.name}
        disabled={locked}
        autoFocus
        autoCapitalize="off"
        spellCheck={false}
        onValueChange={(name) => setDraft({ ...d, name })}
      />
      {capability.transports.length > 1 && (
        <Select
          label="Transport"
          value={d.transport}
          disabled={locked}
          groups={[
            {
              label: "Transport",
              options: capability.transports.map((t) => ({
                value: t,
                label: t === "stdio" ? "stdio" : "HTTP",
              })),
            },
          ]}
          onValueChange={(value) =>
            setDraft({ ...d, transport: value as McpTransport })
          }
        />
      )}
      <Input
        aria-label={d.transport === "stdio" ? "Command" : "URL"}
        controlSize="sm"
        placeholder={d.transport === "stdio" ? "Command" : "https://"}
        value={d.target}
        disabled={locked}
        autoCapitalize="off"
        spellCheck={false}
        onValueChange={(target) => setDraft({ ...d, target })}
      />
      {d.transport === "stdio" && (
        <Textarea
          aria-label="Arguments, one per line"
          placeholder="Arguments, one per line"
          value={d.args}
          disabled={locked}
          onChange={(e) => setDraft({ ...d, args: e.target.value })}
        />
      )}
      <Textarea
        aria-label={
          d.transport === "stdio"
            ? "Environment variable names, one per line"
            : "Header names, one per line"
        }
        placeholder={
          d.transport === "stdio"
            ? "Environment variable names, one per line"
            : "Header names, one per line"
        }
        value={d.keys}
        disabled={locked}
        onChange={(e) => setDraft({ ...d, keys: e.target.value })}
      />
      {[...new Set(lines(d.keys))].map((key) => {
        const has = !!old && saved.includes(envName(old.slot, key));
        return (
          <Input
            key={key}
            aria-label={`Value of ${key}`}
            controlSize="sm"
            type="password"
            placeholder={has ? `${key}: saved, leave empty to keep` : key}
            value={d.values[key] ?? ""}
            disabled={locked}
            autoComplete="off"
            onValueChange={(value) =>
              setDraft({ ...d, values: { ...d.values, [key]: value } })
            }
          />
        );
      })}
      <ToolsDisclosure
        draft={d}
        server={old}
        backend={backend}
        disabled={locked}
        onChange={(next) => setDraft({ ...d, ...next })}
      />
      {d.name && problem(d) && (
        <p className="m-0 text-caption text-subtle">{problem(d)}</p>
      )}
      <span className="flex items-center justify-end gap-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => {
            setDraft(undefined);
            setError(undefined);
          }}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          variant="prominent"
          disabled={!!problem(d)}
          loading={pending}
        >
          Save
        </Button>
      </span>
    </form>
  );
  const empty = !list.servers.length && !inherited.length && !draft;
  return (
    <div className="mt-section-gap">
      <InlineHeader
        title="MCP servers"
        subtitle={`Servers this agent starts with. Values stay on ${backend.where}.`}
        actions={
          <Button
            size="sm"
            disabled={locked || !!draft || !check.ok}
            onClick={() => setDraft(edit())}
          >
            <PlusIcon size={17} aria-hidden="true" />
            Add server
          </Button>
        }
      />
      {backend.notice && (
        <p role="alert" className="m-0 mb-2 text-body-sm">
          {backend.notice}
        </p>
      )}
      {!check.ok && (
        <div className="mb-2">
          <SettingsGroup>
            <div className="flex items-center justify-between gap-3 px-3 py-2">
              <p role="alert" className="m-0 text-body-sm">
                {check.reason}
              </p>
              <Button
                size="sm"
                disabled={locked}
                loading={pending}
                onClick={() => void save(EMPTY_LIST, undefined, "Reset")}
              >
                Reset MCP servers
              </Button>
            </div>
          </SettingsGroup>
        </div>
      )}
      <SettingsGroup>
        {empty ? (
          <p className="m-0 px-3 py-4 text-center text-body-sm text-subtle">
            No MCP servers yet
          </p>
        ) : (
          <div
            className={`${ROW} ${styles.headings} text-caption text-subtle`}
            aria-hidden="true"
          >
            <span>Server</span>
            <span>Values</span>
            <span>On</span>
            <span />
          </div>
        )}
        {list.servers.map((s) => {
          if (draft?.replacing === s.name) return editor(draft);
          const conflict =
            inherited.some((i) => i.name === s.name) ||
            configNames.includes(s.name);
          const missing = unset(s);
          return (
            <div key={s.name} className={ROW}>
              <span className="flex min-w-0 flex-col">
                <span
                  className="truncate font-mono text-body-sm"
                  title={s.name}
                >
                  {s.name}
                </span>
                {conflict ? (
                  // Wraps, so the rename it asks for is never cut off.
                  <span className="text-caption text-subtle">
                    Skipped: the harness's own config has a server with this
                    name. Rename this one.
                  </span>
                ) : (
                  <>
                    <span
                      className="truncate text-caption text-subtle"
                      title={targetOf(s)}
                    >
                      {targetOf(s)}
                    </span>
                    {toolsSummary(s) && (
                      <span
                        className="truncate text-caption text-subtle"
                        title={toolsSummary(s)}
                      >
                        {toolsSummary(s)}
                      </span>
                    )}
                    {s.enabled && failed[s.name] && (
                      <span className="text-caption text-danger">
                        Failed to start: {failed[s.name]}
                      </span>
                    )}
                  </>
                )}
              </span>
              <span>
                {keysOf(s).length === 0 ? null : missing.length ? (
                  <span
                    title={`Not set on ${backend.where}: ${missing.join(", ")}`}
                  >
                    <Badge>Not set</Badge>
                  </span>
                ) : (
                  <Badge>
                    <span aria-hidden="true">•••••• </span>Saved
                  </Badge>
                )}
              </span>
              <Switch
                aria-label={`Use ${s.name}`}
                checked={s.enabled}
                disabled={locked || !!draft}
                onCheckedChange={(on) => void toggle(s, on)}
              />
              <span className="flex justify-end">
                <MenuRoot>
                  <MenuTrigger
                    render={
                      <IconButton
                        aria-label={`${s.name} actions`}
                        title={`${s.name} actions`}
                        icon={<DotsThreeIcon size={16} aria-hidden="true" />}
                        disabled={locked || !!draft}
                      />
                    }
                  />
                  <MenuPopup align="end" size="compact">
                    <MenuItem onClick={() => setDraft(edit(s))}>Edit</MenuItem>
                    <MenuItem tone="danger" onClick={() => void remove(s)}>
                      Remove
                    </MenuItem>
                  </MenuPopup>
                </MenuRoot>
              </span>
            </div>
          );
        })}
        {inherited.map((i) => (
          <div key={`inherited:${i.name}`} className={ROW}>
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-mono text-body-sm" title={i.name}>
                {i.name}
              </span>
              <span className="truncate text-caption text-subtle">
                {i.source}
              </span>
            </span>
            <span />
            <Switch
              aria-label={`Use ${i.name}`}
              checked={list.enabledInherited.includes(i.name)}
              disabled={locked || !!draft || !check.ok}
              onCheckedChange={(on) => void toggleInherited(i.name, on)}
            />
            <span />
          </div>
        ))}
        {draft && !draft.replacing && editor(draft)}
      </SettingsGroup>
      {capability.note && (
        <p className="m-0 mt-2 text-caption text-subtle">{capability.note}</p>
      )}
      {error && (
        <p role="alert" className="m-0 mt-2 text-body-sm">
          {error}
        </p>
      )}
      {(changed || unapplied) && (
        <div className="mt-2">
          <SettingsGroup>
            <div className="flex items-center justify-between gap-3 px-3 py-2">
              <p role="status" className="m-0 text-body-sm">
                {changed
                  ? `Your ${capability.label} config changed since this agent started. Restart the agent to apply it.`
                  : "Changes reach this agent's next session. Restart the agent to apply them now."}
              </p>
              <Button
                ref={restart}
                size="sm"
                disabled={locked || !!draft}
                loading={restarting}
                focusableWhenDisabled
                onClick={() => setConfirm(true)}
              >
                Restart agent
              </Button>
            </div>
          </SettingsGroup>
        </div>
      )}
      {confirm && (
        <AlertDialog
          title="Restart this agent?"
          description="Its processes stop, and its next message starts them with your current config. Other agents keep running."
          finalFocus={restart}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button
                variant="prominent"
                onClick={() => {
                  setConfirm(false);
                  setRestarting(true);
                  setError(undefined);
                  restartAgent()
                    .then(() => {
                      setChanged(false);
                      setUnapplied(false);
                      read();
                    })
                    .catch((reason: unknown) => setError(message(reason)))
                    .finally(() => setRestarting(false));
                }}
              >
                Restart
              </Button>
            </>
          }
        />
      )}
    </div>
  );
}

/** Which of a server's tools the agent gets: every one, only those picked,
 * or all but those. A saved server's known tools (`backend.toolNames`) are
 * checkboxes; other names, and patterns with `*` and `?`, are added as
 * chips. */
function ToolsDisclosure({
  draft: d,
  server,
  backend,
  disabled,
  onChange,
}: Readonly<{
  draft: Draft;
  server: McpServer | undefined;
  backend: McpBackend;
  disabled: boolean;
  onChange: (next: Pick<Draft, "toolMode" | "tools">) => void;
}>) {
  const [open, setOpen] = useState(d.toolMode !== "all");
  const [found, setFound] = useState<readonly string[] | undefined>();
  const [failed, setFailed] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const load = backend.toolNames;
  // Listing can start the server (a host probes it), so only once asked.
  const wanted = open && d.toolMode !== "all";
  useEffect(() => {
    if (!wanted || !server || !load) return;
    let live = true;
    setLoading(true);
    setFailed(undefined);
    setFound(undefined);
    load(server).then(
      (names) => {
        if (!live) return;
        setFound([...new Set(names)].sort());
        setLoading(false);
      },
      (reason: unknown) => {
        if (!live) return;
        setFailed(message(reason));
        setLoading(false);
      },
    );
    return () => {
      live = false;
      setLoading(false);
    };
  }, [wanted, server, load]);
  const picked = lines(d.tools);
  const pick = (name: string, on: boolean) =>
    onChange({
      toolMode: d.toolMode,
      tools: (on ? [...picked, name] : picked.filter((n) => n !== name)).join(
        "\n",
      ),
    });
  // Known tools are checkboxes; any other picked name, such as a wildcard,
  // is a chip.
  const known = found ?? [];
  const patterns = picked.filter((n) => !known.includes(n));
  const [typed, setTyped] = useState("");
  const wanting = typed.trim();
  const typedProblem = !wanting
    ? undefined
    : !TOOL.test(wanting)
      ? "Use letters, numbers, ., :, /, -, _, * and ? in tool names"
      : picked.length >= MAX_TOOLS && !picked.includes(wanting)
        ? `List at most ${MAX_TOOLS} tools`
        : undefined;
  const add = () => {
    if (!wanting || typedProblem) return;
    if (!picked.includes(wanting)) pick(wanting, true);
    setTyped("");
  };
  const summary =
    d.toolMode === "all"
      ? "All tools"
      : `${d.toolMode === "allow" ? "Only" : "All but"} ${picked.length} ${
          picked.length === 1 ? "tool" : "tools"
        }`;
  return (
    <details
      className="flex flex-col gap-2"
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-default text-body-sm">
        Tools <span className="text-caption text-subtle">{summary}</span>
      </summary>
      <div className="mt-2 flex flex-col gap-2">
        <Select
          label="Which tools"
          value={d.toolMode}
          disabled={disabled}
          groups={[{ label: "Which tools", options: [...TOOL_MODES] }]}
          onValueChange={(value) =>
            onChange({ toolMode: value as ToolMode, tools: d.tools })
          }
        />
        {d.toolMode !== "all" && (
          <>
            {loading ? (
              <p role="status" className="m-0 text-caption text-subtle">
                Listing its tools…
              </p>
            ) : known.length ? (
              <fieldset
                aria-label="Tools"
                className="m-0 flex max-h-48 min-w-0 flex-col gap-1 overflow-y-auto border-0 p-0"
              >
                {known.map((name) => (
                  <Checkbox
                    key={name}
                    size="sm"
                    label={<span className="font-mono">{name}</span>}
                    checked={picked.includes(name)}
                    disabled={disabled}
                    onCheckedChange={(on) => pick(name, on)}
                  />
                ))}
              </fieldset>
            ) : (
              <p className="m-0 text-caption text-subtle">
                {failed
                  ? `Couldn't list its tools (${failed}). Add their names below.`
                  : load
                    ? "Its tools are listed here once the server has run. Until then, add their names."
                    : "Add the tools' names."}
              </p>
            )}
            {patterns.length > 0 && (
              <ul
                aria-label={known.length ? "Patterns" : "Tool names"}
                className="m-0 flex list-none flex-wrap gap-1 p-0"
              >
                {patterns.map((name) => (
                  <li key={name}>
                    <Badge>
                      <span className="font-mono">{name}</span>
                      <button
                        type="button"
                        className="-me-1 ms-1 inline-flex cursor-default items-center border-0 bg-transparent p-0 text-subtle hover:text-primary disabled:opacity-50"
                        aria-label={`Remove ${name}`}
                        disabled={disabled}
                        onClick={() => pick(name, false)}
                      >
                        <XIcon aria-hidden="true" className="size-3" />
                      </button>
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex items-center gap-2">
              <Input
                aria-label={known.length ? "Add pattern" : "Add tool"}
                controlSize="sm"
                placeholder={
                  known.length
                    ? "Add a pattern, such as archive_*"
                    : "Add a tool name or pattern, such as archive_*"
                }
                value={typed}
                disabled={disabled}
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                onValueChange={(value) => setTyped(value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  add();
                }}
              />
              <Button
                variant="subtle"
                size="sm"
                disabled={disabled || !wanting || Boolean(typedProblem)}
                onClick={add}
              >
                Add
              </Button>
            </div>
            {typedProblem && (
              <p className="m-0 text-caption text-subtle">{typedProblem}</p>
            )}
          </>
        )}
      </div>
    </details>
  );
}
