// Self-hosted remote agent type: creation forms, Settings tab, and agent type registration.
import {
  CONCURRENCY_OPTIONS,
  CONCURRENCY_VALUES,
  DEFAULT_CONCURRENCY,
  EMPTY,
  HOST_SHARED_NOTE,
  RESPOND_TO_OPTIONS,
  sharedWithPeople,
  RUNNERS,
  isCustomRuntime,
  runtimesFrom,
  runtimeTitle,
  accessOptions,
  accessPatch,
  applyGuestConstraints,
  applyRespondToChange,
  applyRunnerChange,
  asConfig,
  parseAllowlistText,
  rebaseDraft,
} from "./config.js";
import { machineById } from "./client.js";
import {
  machineForAgent,
  primaryWssUrl,
} from "../../features/agents/remote-machines";
import { localBuzzHost } from "../../features/agents/local-buzz-host";
import { CloudIcon } from "../../shared/design-system/icons";
import { Accordion } from "../../shared/design-system/ui/Accordion";
import { Badge } from "../../shared/design-system/ui/Badge";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { claudeState } from "../one-claude/claude-state";
import { selfHostedProvider } from "../self-hosted-provider";
import {
  effortOptions,
  modelChoices,
  profileOptions,
  useModels,
  useProfiles,
  useServerInfo,
} from "./ui.js";
import {
  QuotaRecoveryRows,
  RecoveryStatusCard,
  normalizeRecoveryDraft,
  recoveryActions,
  recoveryChanged,
  recoveryPatch,
  useRecoveryStatus,
} from "./recovery.js";
import { RuntimeSchedulerRows, formatDenials } from "./schedulers.js";
import { createMcpSection } from "./mcp.js";
import { watchOrPoll } from "./visible.js";
import { plainProblem } from "./problems.js";

/** Service states buzz-host reports, in words, with their badge tone. */
const SERVICE_STATUS = {
  running: ["Running", "success"],
  active: ["Running", "success"],
  activating: ["Starting"],
  deactivating: ["Stopping"],
  inactive: ["Stopped"],
  stopped: ["Stopped"],
  failed: ["Failed", "danger"],
};

export function createType({
  React,
  client,
  ctx,
  uiKit,
  invalidateCatalog,
  ActivityTab,
  Abilities,
  useSwitching = () => false,
  shareAccess,
  onShared,
  machineSharing,
  hostedModels,
  hostedSessions,
  savePick,
}) {
  const { h } = uiKit;

  // ----- Buzz's own controls -----
  // Our Buzz build provides its setting components as "agentUi"; the Agents
  // plugin that draws these fields and tabs is what provides it.
  const agentUi = () => ctx.reflect.get("agentUi");
  const one = (options) => [{ label: "", options }];
  const { McpServersSection } = createMcpSection({ React, client });

  /**
   * The runtimes to pick from: the machine's own list (built-ins and the
   * owner's custom runtimes, which run only on the host runner), and
   * `current` as long as it is one the machine no longer offers.
   */
  function runtimeOptionsFor(serverInfo, current, { sandboxed = false } = {}) {
    const allowed = new Set(
      serverInfo?.role === "guest"
        ? (serverInfo.limits?.allowedRuntimes ?? [])
        : [],
    );
    const options = runtimesFrom(serverInfo)
      .filter(
        (r) =>
          (allowed.size === 0 || allowed.has(r.id)) &&
          !(sandboxed && isCustomRuntime(r.id)),
      )
      .map((r) => ({
        value: r.id,
        label: r.title,
        // Moved there, the agent couldn't answer. A sandbox brings its own.
        ...(r.available === false && r.id !== current && !sandboxed
          ? { disabled: true, description: "Not available on this machine" }
          : {}),
      }));
    if (current === "codex")
      options.push({
        value: current,
        label: `${runtimeTitle(current)} (no longer supported)`,
      });
    else if (current && !options.some((o) => o.value === current))
      options.push({
        value: current,
        label: `${runtimeTitle(current, serverInfo)} (not available on this machine)`,
      });
    return options;
  }

  function concurrencyOptionsFor(serverInfo) {
    if (serverInfo?.role !== "guest") return CONCURRENCY_OPTIONS;
    const max = Number(serverInfo.limits?.maxConcurrency) || 2;
    return CONCURRENCY_VALUES.filter((n) => n <= max).map((n) => ({
      value: String(n),
      label:
        n === 1 ? "1 (sequential)" : n === max ? `${n} (max)` : `${n} parallel`,
    }));
  }

  /** One line naming the "More options" choices, for the collapsed row. */
  function moreSummary(effective, { hermes, canUseHost }) {
    const respondTo = effective.respondTo || "owner-only";
    const runner = effective.runner || (canUseHost ? "host" : "docker");
    const concurrency = Number(effective.concurrency) || DEFAULT_CONCURRENCY;
    return [
      hermes && `Profile ${effective.profile || "default"}`,
      RESPOND_TO_OPTIONS.find((o) => o.value === respondTo)?.label ?? respondTo,
      runner === "host"
        ? "Runs directly on the machine"
        : (RUNNERS.find((r) => r.id === runner)?.title ?? runner),
      `${concurrency} parallel`,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /** One line naming the Advanced settings, for their collapsed row. */
  function advancedSummary(draft, { denials }) {
    return [
      (draft.runner || "host") === "host"
        ? "Runs directly on the machine"
        : "Runs in a Docker sandbox",
      formatDenials(denials).replace(/\.$/, ""),
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /**
   * Harness, Hermes profile, Model, Concurrency, Access and Runner rows, for a
   * SettingsGroup. With `collapsible` (the Create popup), only Harness and
   * Model show; the rest sit behind a "More options" row whose subtitle names
   * their current values, so the defaults stay visible without crowding.
   * An existing agent splits them: `part: "identity"` is Harness, `runsOn`,
   * Hermes profile and Model (the Identity tab); on the Settings tab,
   * `part: "operations"` is Concurrency and Access, and `part: "advanced"` is
   * Runner.
   *
   * Share access (the agent's profile) picks people, so "Specific people" is
   * a choice here only for an agent that has some: `people` is its saved list.
   */
  function RuntimeRows({
    ui,
    draft,
    onChange,
    disabled,
    serverInfo,
    machineId = "",
    collapsible = false,
    chooseRuntime = true,
    runsOn,
    part = "all",
    people = [],
  }) {
    const [expanded, setExpanded] = React.useState(false);
    const showIdentity = part === "all" || part === "identity";
    const isGuest = serverInfo?.role === "guest";
    const canUseHost =
      !isGuest || serverInfo?.limits?.allowHostDesktop === true;
    const effective = isGuest
      ? applyGuestConstraints(draft, serverInfo)
      : draft;
    const sandboxed =
      (effective.runner || (canUseHost ? "host" : "docker")) !== "host";
    const { models, efforts, error } = useModels(
      React,
      client,
      effective.runtime,
      !isGuest && !sandboxed ? effective.profile : "",
      machineId,
    );
    const hermes = !isGuest && effective.runtime === "hermes" && !sandboxed;
    const { profiles, error: profileError } = useProfiles(
      React,
      client,
      hermes && showIdentity,
      machineId,
    );
    const choice = modelChoices(models);
    const respondTo = effective.respondTo || "owner-only";
    const showMore = part !== "identity" && (!collapsible || expanded);
    const showOperations = showMore && part !== "advanced";
    const accessHint = [
      shareAccess &&
        (part === "all"
          ? "Once it's created, add people with Who can talk to it on its profile."
          : "Add or remove people with Who can talk to it on its profile."),
      sharedWithPeople(respondTo) &&
        (effective.runner || "host") === "host" &&
        HOST_SHARED_NOTE,
    ]
      .filter(Boolean)
      .join(" ");
    const runnerChoices = canUseHost
      ? RUNNERS.map((r) => ({ value: r.id, label: r.title }))
      : RUNNERS.filter((r) => r.id !== "host").map((r) => ({
          value: r.id,
          label: r.title,
        }));
    const profileRow =
      hermes &&
      h(ui.Select, {
        label: "Hermes profile",
        variant: "preference",
        value: effective.profile || "",
        disabled: disabled || profiles === undefined,
        ...(profileError
          ? { description: `Profile list unavailable: ${profileError}` }
          : {}),
        groups: one(profileOptions(profiles, effective.profile)),
        onValueChange: (profile) => onChange({ ...effective, profile }),
      });
    return h(
      React.Fragment,
      null,
      showIdentity &&
        chooseRuntime &&
        h(ui.Select, {
          label: "Harness",
          variant: "preference",
          value: effective.runtime,
          disabled,
          groups: one(
            runtimeOptionsFor(serverInfo, effective.runtime, { sandboxed }),
          ),
          onValueChange: (runtime) =>
            onChange({
              ...effective,
              runtime,
              model: "",
              effort: "",
              profile: "",
            }),
        }),
      runsOn && h(RunsOnRow, { ui, place: runsOn }),
      showIdentity && !collapsible && profileRow,
      showIdentity &&
        h(ui.ModelPicker, {
          label: "Model",
          models: choice.models,
          groupByFamily: choice.byFamily,
          value: effective.model,
          allowCustomModel: true,
          defaultLabel: "Harness default",
          defaultDescription: "The model this harness uses on the machine",
          loading: models === undefined,
          disabled,
          ...(error ? { description: `Model list unavailable: ${error}` } : {}),
          onChange: (model) => onChange({ ...effective, model }),
        }),
      // Only for a harness that lists effort levels (or an agent that already has one saved).
      showIdentity &&
        (efforts?.length > 0 || Boolean(effective.effort)) &&
        h(ui.Select, {
          label: "Effort",
          variant: "preference",
          value: effective.effort || "",
          disabled,
          groups: one(effortOptions(efforts, effective.effort)),
          onValueChange: (effort) => onChange({ ...effective, effort }),
        }),
      collapsible &&
        h(ui.PreferenceRow, {
          title: "More options",
          subtitle: moreSummary(effective, { hermes, canUseHost }),
          trailing: h(
            ui.Button,
            {
              size: "sm",
              disabled,
              "aria-expanded": showMore,
              onClick: () => setExpanded((v) => !v),
            },
            showMore ? "Hide" : "Change",
          ),
        }),
      collapsible && showMore && profileRow,
      showOperations &&
        h(ui.Select, {
          label: "Parallel conversations",
          variant: "preference",
          value: String(
            effective.concurrency ??
              (isGuest
                ? (serverInfo?.limits?.maxConcurrency ?? 2)
                : DEFAULT_CONCURRENCY),
          ),
          disabled,
          groups: one(concurrencyOptionsFor(serverInfo)),
          onValueChange: (v) =>
            onChange({
              ...effective,
              concurrency: Number(v) || DEFAULT_CONCURRENCY,
            }),
        }),
      showOperations &&
        h(ui.Select, {
          label: "Who can talk to this agent",
          variant: "preference",
          value: respondTo,
          disabled,
          ...(accessHint ? { description: accessHint } : {}),
          groups: one(accessOptions(people, respondTo)),
          onValueChange: (nextMode) =>
            onChange({
              ...applyRespondToChange(effective, nextMode),
              ...(nextMode === "allowlist"
                ? { respondToAllowlist: people }
                : {}),
              ...(!canUseHost
                ? { runner: "docker", profile: "" }
                : isGuest
                  ? { profile: "" }
                  : {}),
            }),
        }),
      showMore &&
        part !== "operations" &&
        h(ui.Select, {
          label: "Sandbox runner",
          variant: "preference",
          value: effective.runner || (canUseHost ? "host" : "docker"),
          disabled: disabled || !canUseHost,
          ...(!canUseHost
            ? {
                description:
                  "Guest accounts always run agents in an isolated Docker sandbox.",
              }
            : {}),
          groups: one(runnerChoices),
          onValueChange: (nextRunner) =>
            onChange(applyRunnerChange(effective, nextRunner)),
        }),
    );
  }

  /** The agent's service on its machine, as systemd names its state. */
  function ServiceBadge({ status }) {
    const [label, tone] = SERVICE_STATUS[status] ?? [status || "Unknown"];
    return h(Badge, { tone }, label);
  }

  const RunsOnRow = ({ ui, place }) =>
    h(ui.PreferenceRow, {
      title: "Runs on",
      trailing: h("span", { className: "text-body-sm text-secondary" }, place),
    });

  /** What an agent runs with, read from buzz-host. */
  function useRunsWith(pubkey) {
    const [state, setState] = React.useState({ text: "Reading…" });
    React.useEffect(() => {
      const controller = new AbortController();
      client
        .call("settings.get", { pubkey }, { signal: controller.signal })
        .then(
          (s) => {
            if (controller.signal.aborted) return;
            const text = [
              s.runner && s.runner !== "host" && s.runner,
              s.respondTo === "anyone"
                ? "shared with everyone"
                : s.respondTo === "allowlist" &&
                  `shared with ${(s.respondToAllowlist ?? []).length} ${(s.respondToAllowlist ?? []).length === 1 ? "person" : "people"}`,
              s.profile && `profile ${s.profile}`,
              s.model || "harness default",
            ]
              .filter(Boolean)
              .join(" · ");
            setState({ text, harness: runtimeTitle(s.runtime) });
          },
          (e) =>
            !controller.signal.aborted &&
            setState({ text: String(e.message ?? e) }),
        );
      return () => controller.abort();
    }, [pubkey]);
    return state;
  }

  // ----- creation fields -----
  // New agent: Buzz's own Harness and Runs on rows (or a Harness row here), Hermes profile and Model rows
  // (CreateConfiguration), then Instructions (Create), as Buzz's hosted types
  // lay them out. In Buzz's review of an agent's proposed edit, only the name and, when proposed, the instructions change,
  // so the rest shows as it is.
  function CreateConfiguration({
    agent,
    config,
    onChange,
    disabled,
    harnessControl,
    onReadyChange,
  }) {
    React.useEffect(() => onReadyChange?.(true), [onReadyChange]);
    const ui = agentUi();
    const machineId =
      typeof config?.machineId === "string" ? config.machineId : "";
    const { info: serverInfo } = useServerInfo(React, client, machineId);
    const isGuest = serverInfo?.role === "guest";
    const draft = isGuest
      ? applyGuestConstraints(asConfig(config), serverInfo)
      : asConfig(config);
    React.useEffect(() => {
      if (agent || !isGuest) return;
      const raw = asConfig(config);
      const constrained = applyGuestConstraints(raw, serverInfo);
      if (
        constrained.runner !== raw.runner ||
        constrained.runtime !== raw.runtime ||
        constrained.concurrency !== raw.concurrency ||
        constrained.profile !== raw.profile
      ) {
        onChange(constrained);
      }
    }, [agent, isGuest, serverInfo]);
    if (agent) return h(RunsWith, { ui, agent });
    return h(
      ui.SettingsGroup,
      null,
      harnessControl,
      h(RuntimeRows, {
        ui,
        draft,
        onChange,
        disabled,
        serverInfo,
        machineId,
        collapsible: true,
        // Buzz's own Harness row, above the machine, chooses it.
        chooseRuntime: !harnessControl,
      }),
    );
  }

  function RunsWith({ ui, agent }) {
    const { text, harness } = useRunsWith(agent.pubkey);
    const place = usePlace(agent);
    const hint =
      "Unchanged by this review; change it in the agent's Settings tab.";
    return h(
      ui.SettingsGroup,
      null,
      harness &&
        h(ui.PreferenceRow, {
          title: "Harness",
          trailing: h(
            "span",
            { className: "text-body-sm text-secondary" },
            harness,
          ),
        }),
      h(RunsOnRow, { ui, place }),
      h(ui.PreferenceRow, {
        title: "Runs with",
        subtitle: hint,
        trailing: h("span", { className: "text-body-sm text-secondary" }, text),
      }),
    );
  }

  function Create({ agent, proposal, config, onChange, disabled }) {
    const ui = agentUi();
    const draft = asConfig(config);
    const set = (instructions) => onChange({ ...draft, instructions });
    if (agent && proposal) {
      if (proposal.instructions === undefined)
        return h(
          ui.SettingsGroup,
          null,
          h(ui.PreferenceRow, {
            title: "Instructions",
            subtitle: "Unchanged by this proposal.",
          }),
        );
      return h(ui.AgentInstructions, {
        value: draft.instructions,
        disabled,
        description: "Proposed; edit before saving if you like.",
        onChange: set,
      });
    }
    if (agent) return null;
    return h(ui.AgentInstructions, {
      creation: true,
      value: draft.instructions,
      disabled,
      onChange: set,
    });
  }

  // ----- settings tab for an existing agent -----
  // Buzz splits a type's settings tab (splitSettings) into Identity (runtime,
  // model and instructions, as Buzz's harnesses show them) and Settings (the
  // server, restart, logs and the agent's details).
  function SettingsTab(props) {
    const ui = agentUi();
    return ui ? h(AgentSettings, { ...props, ui }) : null;
  }

  /** The agent's saved settings and instructions on buzz-host. */
  function useHosted(pubkey) {
    const [loaded, setLoaded] = React.useState();
    const [error, setError] = React.useState("");
    const [revision, setRevision] = React.useState(0);
    React.useEffect(() => {
      const controller = new AbortController();
      const { signal } = controller;
      setError("");
      Promise.all([
        client.call("settings.get", { pubkey }, { signal }),
        client.call("instructions.get", { pubkey }, { signal }),
      ]).then(
        ([s, i]) =>
          !signal.aborted &&
          setLoaded({
            pubkey,
            runtime: s.runtime,
            model: s.model ?? "",
            effort: s.effort ?? "",
            profile: s.profile ?? "",
            concurrency: Number(s.concurrency) || 4,
            runner: s.runner || "host",
            respondTo: s.respondTo || "owner-only",
            respondToAllowlist: parseAllowlistText(s.respondToAllowlist),
            quotaRecovery: normalizeRecoveryDraft(s.quotaRecovery, s.runtime),
            schedulerDenials: s.schedulerDenials ?? null,
            instructions: i.instructions,
            // The version an edit starts from.
            base: i.instructions,
            status: s.status,
          }),
        (e) => !signal.aborted && setError(String(e.message ?? e)),
      );
      return () => controller.abort();
    }, [pubkey, revision]);
    // Changed elsewhere: read again (AgentSettings keeps what is edited here).
    React.useEffect(
      () =>
        watchOrPoll(client, {
          topics: ["agents"],
          pubkey,
          refresh: () => setRevision((r) => r + 1),
          everyMs: Number.POSITIVE_INFINITY,
        }),
      [pubkey],
    );
    return { loaded, setLoaded, error, retry: () => setRevision((r) => r + 1) };
  }

  // Identity holds what makes the agent who it is (Harness, Runs on, Hermes profile,
  // Model, Instructions); Settings holds what it can do and use and how it
  // runs (its switches, MCP servers, Server, Restart, Logs, Access, Sessions,
  // Usage limits, Advanced). Each tab saves only its own fields, so a stale copy on one tab
  // never overwrites the other's.
  function AgentSettings({ ui, agent, settingsSection, settingsContent }) {
    const pubkey = agent.pubkey;
    const form = React.useId();
    const machineId = agentMachineId(agent);
    const place = usePlace(agent);
    const { info: serverInfo } = useServerInfo(React, client, machineId);
    const { loaded, setLoaded, error: loadError, retry } = useHosted(pubkey);
    const [draft, setDraft] = React.useState();
    const [busy, setBusy] = React.useState("");
    // Saving waits for a switch being changed (abilities.js).
    const switching = useSwitching(pubkey);
    const [error, setError] = React.useState("");
    const [notice, setNotice] = React.useState("");
    const [logs, setLogs] = React.useState();
    const recovery = useRecoveryStatus(React, client, pubkey, true);
    const [recoveryBusy, setRecoveryBusy] = React.useState("");
    const [recoveryError, setRecoveryError] = React.useState("");
    const [advanced, setAdvanced] = React.useState([]);
    const before = React.useRef();
    React.useEffect(() => {
      const from = before.current;
      before.current = loaded;
      setDraft((value) =>
        value && loaded && from?.pubkey === loaded.pubkey
          ? rebaseDraft(value, from, loaded)
          : loaded,
      );
    }, [loaded]);
    // Share access saved over this tab: show the new access, keep other edits.
    React.useEffect(() => {
      if (!loaded) return undefined;
      return onShared?.((shared) => {
        if (shared.pubkey !== pubkey) return;
        const access = {
          respondTo: shared.respondTo,
          respondToAllowlist: shared.respondToAllowlist,
        };
        setDraft((value) => value && { ...value, ...access });
        setLoaded((value) => ({ ...value, ...access }));
      });
    }, [pubkey, loaded]);
    const runtimeSide = settingsSection === "runtime";
    const recoveryCard = (compact) =>
      h(RecoveryStatusCard, {
        React,
        ui,
        status: recovery.status,
        error: recoveryError || recovery.error,
        busy: recoveryBusy,
        compact,
        ...recoveryActions({
          client,
          pubkey,
          recovery,
          setBusy: setRecoveryBusy,
          setError: setRecoveryError,
        }),
      });
    const act = async (label, task) => {
      setBusy(label);
      setError("");
      setNotice("");
      try {
        await task();
      } catch (e) {
        setError(String(e.message ?? e));
      } finally {
        setBusy("");
      }
    };
    const messages = h(
      React.Fragment,
      null,
      (error || loadError) &&
        h(
          "p",
          { role: "alert", className: "buzz-field-error" },
          plainProblem(error || loadError),
        ),
      error.startsWith("CHANGED:") &&
        h(
          "div",
          null,
          h(
            ui.Button,
            {
              size: "sm",
              disabled: !!busy,
              onClick: () => {
                setError("");
                const { instructions, base } = loaded;
                setDraft((value) => ({ ...value, instructions, base }));
                retry();
              },
            },
            "Load the new version",
          ),
        ),
      notice &&
        h(
          "p",
          { role: "status", className: "m-0 text-body-sm text-secondary" },
          notice,
        ),
    );
    if (!draft || !loaded)
      return h(
        "div",
        { className: "grid gap-4" },
        loadError
          ? h(
              "div",
              { className: "grid gap-2 justify-items-start" },
              messages,
              h(ui.Button, { onClick: retry }, "Retry"),
            )
          : h(
              "p",
              { role: "status", className: "m-0 text-body-sm text-secondary" },
              "Loading from the agent’s machine…",
            ),
        runtimeSide && settingsContent,
      );
    const submit = (dirty, save) => (event) => {
      event.preventDefault();
      if (dirty && !busy && !switching) void save();
    };
    // The machine restarts an agent that is mid-turn once the turn ends
    // ("when-idle"), so a save never cuts a reply short.
    const saved = (patch, status, restart) => {
      const next = { ...loaded, ...patch, status };
      setDraft(next);
      setLoaded(next);
      // What was read while this was being saved, or changed elsewhere before.
      retry();
      recovery.refresh();
      setNotice(
        restart === "when-idle"
          ? "Saved. It applies when the current turn ends."
          : "Saved. The agent restarted with the new settings.",
      );
    };
    if (runtimeSide) {
      const host = machinePlace(
        machineById(machineId) ?? client.machineFor?.(pubkey),
      );
      // Sent only when changed here: the people are Share access's to change.
      const access = accessPatch(draft, loaded);
      const concurrency = draft.concurrency ?? DEFAULT_CONCURRENCY;
      const runner = draft.runner || "host";
      const dirty =
        concurrency !== loaded.concurrency ||
        runner !== (loaded.runner || "host") ||
        Boolean(access.respondTo) ||
        recoveryChanged(draft.quotaRecovery, loaded.quotaRecovery);
      const qr = normalizeRecoveryDraft(draft.quotaRecovery, loaded.runtime);
      const savedRecovery = {
        ...qr,
        backupModel: qr.backupModel.trim(),
        backupProfile: runner === "host" ? qr.backupProfile : "",
      };
      const recoveryEdit = recoveryPatch(savedRecovery, loaded.quotaRecovery);
      const save = () =>
        act("save", async () => {
          // Only what changed here: the rest may have changed elsewhere since.
          const { status, restart } = await client.call("settings.set", {
            pubkey,
            ...(concurrency !== loaded.concurrency ? { concurrency } : {}),
            ...(runner !== (loaded.runner || "host") ? { runner } : {}),
            ...access,
            ...(Object.keys(recoveryEdit).length
              ? { quotaRecovery: recoveryEdit }
              : {}),
          });
          invalidateCatalog(pubkey);
          // Sandboxing drops a host Hermes profile on the server too.
          saved(
            {
              concurrency,
              runner,
              ...access,
              quotaRecovery: savedRecovery,
              ...(runner !== "host" ? { profile: "" } : {}),
            },
            status,
            restart,
          );
        });
      const advancedNow = advanced.length
        ? undefined
        : advancedSummary(draft, { denials: loaded.schedulerDenials });
      return h(
        "div",
        { className: "grid gap-4" },
        messages,
        Abilities &&
          h(Abilities, {
            agent,
            access: {
              guest: serverInfo?.role === "guest",
              limits: serverInfo?.limits ?? {},
              sandboxed: (loaded.runner || "host") !== "host",
            },
            saving: busy === "save",
          }),
        // Buzz's own MCP servers section (agentUi version 2), kept on the agent's machine.
        h(McpServersSection, {
          ui,
          agent,
          machineId,
          where: machineLabel(agent) || host,
          label: runtimeTitle(loaded.runtime, serverInfo),
        }),
        h(
          ui.SettingsGroup,
          null,
          h(ui.PreferenceRow, {
            title: "Machine",
            subtitle: machineLabel(agent) || host,
            trailing: h(ServiceBadge, { status: loaded.status }),
          }),
          h(ui.PreferenceRow, {
            title: "Restart",
            subtitle: "A turn in progress is cut short.",
            trailing: h(
              ui.Button,
              {
                size: "sm",
                disabled: !!busy,
                onClick: () =>
                  act("restart", async () => {
                    const r = await client.call("restart", { pubkey });
                    // Only the status changed: unsaved edits stay.
                    setLoaded((value) => ({ ...value, status: r.status }));
                    setNotice("Restarted.");
                  }),
              },
              busy === "restart" ? "Restarting…" : "Restart",
            ),
          }),
          h(ui.PreferenceRow, {
            title: "Logs",
            subtitle: "The agent's recent service log on its machine.",
            trailing: h(
              ui.Button,
              {
                size: "sm",
                disabled: !!busy,
                onClick: () =>
                  logs !== undefined
                    ? setLogs(undefined)
                    : act("logs", async () =>
                        setLogs(
                          (await client.call("logs", { pubkey, lines: 120 }))
                            .text,
                        ),
                      ),
              },
              logs !== undefined
                ? "Hide logs"
                : busy === "logs"
                  ? "Loading…"
                  : "Show logs",
            ),
          }),
        ),
        logs !== undefined &&
          h(
            "pre",
            {
              className: "m-0 text-mono-sm",
              style: {
                maxHeight: 360,
                overflow: "auto",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                padding: "var(--space-3)",
                borderRadius: "var(--radius-control)",
                background: "var(--surface-inset)",
                border: "1px solid var(--border-standard)",
              },
            },
            logs || "(no log lines)",
          ),
        h(
          "form",
          {
            id: form,
            className: "grid gap-4 [container-type:inline-size]",
            onSubmit: submit(dirty, save),
          },
          h(
            "div",
            null,
            h(InlineHeader, { title: "Access and sessions" }),
            h(
              ui.SettingsGroup,
              null,
              h(RuntimeRows, {
                ui,
                draft,
                part: "operations",
                disabled: !!busy,
                onChange: setDraft,
                serverInfo,
                machineId,
                people: loaded.respondToAllowlist,
              }),
            ),
          ),
          h(
            "div",
            null,
            h(InlineHeader, { title: "Usage limits" }),
            recoveryCard(false),
          ),
          h(
            ui.SettingsGroup,
            null,
            h(QuotaRecoveryRows, {
              React,
              ui,
              client,
              draft,
              disabled: !!busy,
              serverInfo,
              machineId,
              onChange: (quotaRecovery) =>
                setDraft({ ...draft, quotaRecovery }),
            }),
          ),
          h(
            ui.SettingsGroup,
            null,
            h(Accordion, {
              variant: "settings",
              value: advanced,
              onValueChange: setAdvanced,
              items: [
                {
                  value: "Advanced",
                  triggerDescription: advancedNow,
                  title: h(
                    "span",
                    { className: "grid text-body-sm" },
                    "Advanced",
                    advancedNow &&
                      h(
                        "span",
                        { className: "text-caption text-subtle" },
                        advancedNow,
                      ),
                  ),
                  content: h(
                    React.Fragment,
                    null,
                    h(RuntimeRows, {
                      ui,
                      draft,
                      part: "advanced",
                      disabled: !!busy,
                      onChange: setDraft,
                      serverInfo,
                      machineId,
                    }),
                    h(RuntimeSchedulerRows, {
                      React,
                      ui,
                      denials: loaded.schedulerDenials,
                    }),
                  ),
                },
              ],
            }),
          ),
          h(ui.AgentSaveButton, {
            form,
            saving: busy === "save",
            dirty,
            disabled: !dirty || !!busy || switching,
          }),
        ),
        settingsContent,
      );
    }
    const runtimeChanged =
      draft.runtime !== loaded.runtime ||
      draft.model.trim() !== loaded.model ||
      (draft.effort || "") !== (loaded.effort || "") ||
      draft.profile !== loaded.profile;
    const instructionsChanged = draft.instructions !== loaded.instructions;
    const dirty = runtimeChanged || instructionsChanged;
    const hostRunner = (loaded.runner || "host") === "host";
    const save = () =>
      act("save", async () => {
        // Either call may answer that the restart waits for the turn to end.
        let restart;
        if (instructionsChanged)
          ({ restart } =
            (await client.call("instructions.set", {
              pubkey,
              instructions: draft.instructions,
              base: draft.base,
            })) ?? {});
        // Saved, whatever the next call does: a retry starts from here.
        const { instructions } = draft;
        const text = { instructions, base: instructions };
        if (instructionsChanged) {
          setDraft((value) => ({ ...value, base: instructions }));
          setLoaded((value) => ({ ...value, ...text }));
        }
        let status = loaded.status;
        let quotaRecovery = loaded.quotaRecovery;
        if (runtimeChanged) {
          const answer = await client.call("settings.set", {
            pubkey,
            runtime: draft.runtime,
            model: draft.model.trim(),
            effort: draft.effort || "",
            profile: hostRunner ? draft.profile : "",
            // This app lists the machine's custom runtimes: buzz-host lets it move an agent off one.
            customRuntimes: true,
          });
          status = answer.status;
          if (answer.restart === "when-idle") restart = answer.restart;
          // The server drops a backup runtime that is now the primary.
          quotaRecovery = normalizeRecoveryDraft(
            loaded.quotaRecovery,
            draft.runtime,
          );
          invalidateCatalog(pubkey);
        }
        saved(
          {
            runtime: draft.runtime,
            model: draft.model.trim(),
            effort: draft.effort || "",
            profile: hostRunner ? draft.profile : "",
            ...(instructionsChanged ? text : {}),
            quotaRecovery,
          },
          status,
          restart,
        );
      });
    return h(
      "form",
      {
        id: form,
        className: "grid gap-4 [container-type:inline-size]",
        onSubmit: submit(dirty, save),
      },
      messages,
      recoveryCard(true),
      h(
        ui.SettingsGroup,
        null,
        h(RuntimeRows, {
          ui,
          draft,
          part: "identity",
          runsOn: place,
          disabled: !!busy,
          onChange: setDraft,
          serverInfo,
          machineId,
        }),
      ),
      h(ui.AgentInstructions, {
        value: draft.instructions,
        disabled: !!busy,
        description:
          "Saving restarts the agent. If it’s replying, the change applies when the current turn ends.",
        onChange: (instructions) => setDraft({ ...draft, instructions }),
      }),
      h(ui.AgentSaveButton, {
        form,
        saving: busy === "save",
        dirty,
        disabled: !dirty || !!busy || switching,
      }),
    );
  }

  // The machine an existing agent runs on: the one it was created on
  // (config.machineId), else the one whose list returned it. Calls that name
  // no agent (models, Hermes profiles, hello) must go there, not to the
  // active machine, or another machine's runtimes show up in its settings.
  function agentMachineId(agent) {
    return (
      (machineById(agent?.config?.machineId) ?? machineForAgent(agent?.pubkey))
        ?.id ?? ""
    );
  }

  // Where a machine is, for "buzz-host on …": its host name, or its own name
  // when it is reached some other way (an SSH forward, Iroh).
  function machinePlace(machine) {
    const url = machine ? primaryWssUrl(machine) : "";
    return /^wss:/.test(url)
      ? url.replace(/^wss:\/\//, "").replace(/[:/].*$/, "")
      : machine?.name || "your machine";
  }

  const machineOf = (agent) =>
    machineById(agent?.config?.machineId) ?? machineForAgent(agent?.pubkey);
  const isHere = (machine) =>
    Boolean(machine) && claudeState().hereMachine()?.id === machine.id;

  /** Where an agent runs, for its "Runs on" row. */
  function usePlace(agent) {
    return React.useSyncExternalStore(localBuzzHost().subscribe, () =>
      isHere(machineOf(agent))
        ? "This computer"
        : machineLabel(agent) || "Your machine",
    );
  }

  // "Runs on <machine>" for the agent card: the machine the agent was created on
  // (config.machineId) or, failing that, the one whose list returned it. A
  // name that is still a bare host ("omarchy.tail…ts.net:8446") shows its first
  // label; an unnamed legacy machine keeps the generic wording.
  function machineLabel(agent) {
    const machine = machineOf(agent);
    const name = typeof machine?.name === "string" ? machine.name.trim() : "";
    if (!name || name === "Remote machine") return "";
    if (/^[\w-]+(\.[\w-]+)+(:\d+)?$|^[\w-]+:\d+$/.test(name))
      return name.split(/[.:]/)[0];
    return name;
  }

  const omarchyType = {
    id: "omarchy",
    title: "Your machines",
    description:
      "Runs on one of your machines, so it keeps answering while this computer is off.",
    defaults: () => ({ config: { ...EMPTY } }),
    adopt: (carry, saved) => ({
      ...asConfig(saved),
      instructions: carry.instructions ?? asConfig(saved).instructions,
    }),
    carry: (config) => ({ instructions: asConfig(config).instructions }),
    summary: (agent) => {
      if (isHere(machineOf(agent))) return "Runs on this computer";
      const name = machineLabel(agent);
      return name ? `Runs on ${name}` : "Runs on your machine";
    },
    Create,
    CreateConfiguration,
    tabs: [
      {
        id: "activity",
        title: "Activity",
        role: "activity",
        component: ActivityTab,
      },
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        splitSettings: true,
        component: SettingsTab,
      },
    ],
    // Buzz's Share access dialog (share button on the agent's profile) reads and writes this.
    ...(shareAccess ? { shareAccess } : {}),
    // Buzz's Machines page (Share on a machine card) reads and changes who a machine is shared with.
    ...(machineSharing ? { machineSharing } : {}),
    remote: {
      async provision({ name, picture, community, config, signal }) {
        const machineId =
          typeof config?.machineId === "string" ? config.machineId : "";
        const session =
          (machineId
            ? client.sessionFor?.(machineId)
            : client.snapshot().session) ?? null;
        const c = applyGuestConstraints(asConfig(config), session);
        return client.call(
          "provision",
          {
            name,
            picture,
            community,
            config: {
              runtime: c.runtime,
              model: c.model.trim(),
              effort: c.effort || "",
              profile:
                c.runtime === "hermes" && c.runner === "host" ? c.profile : "",
              concurrency: Number(c.concurrency) || DEFAULT_CONCURRENCY,
              runner: c.runner,
              respondTo: c.respondTo,
              respondToAllowlist: c.respondToAllowlist,
              instructions: c.instructions,
            },
          },
          { signal, ...(machineId ? { machineId } : {}) },
        );
      },
      async activate({ pubkey, name, community, auth, config, signal }) {
        const machineId =
          typeof config?.machineId === "string" ? config.machineId : "";
        const session =
          (machineId
            ? client.sessionFor?.(machineId)
            : client.snapshot().session) ?? null;
        const c =
          config === undefined
            ? undefined
            : applyGuestConstraints(asConfig(config), session);
        await client.call(
          "activate",
          {
            pubkey,
            name,
            community,
            auth,
            ...(c
              ? {
                  config: {
                    runtime: c.runtime,
                    model: c.model.trim(),
                    effort: c.effort || "",
                    profile:
                      c.runtime === "hermes" && c.runner === "host"
                        ? c.profile
                        : "",
                    // Left out when the agent's own config names none: the host keeps what it saved.
                    concurrency: Number(config?.concurrency)
                      ? Number(c.concurrency)
                      : undefined,
                    runner: c.runner,
                    respondTo: c.respondTo,
                    respondToAllowlist: c.respondToAllowlist,
                    instructions: c.instructions,
                  },
                }
              : {}),
          },
          { signal, timeoutMs: 180000, ...(machineId ? { machineId } : {}) },
        );
      },
      async profile({ pubkey, community, name, picture, signal }) {
        await client.call(
          "profile",
          { pubkey, community, name, picture },
          { signal },
        );
      },
      // Buzz's Stop for a turn in one conversation (channel + thread root).
      async interrupt({ pubkey, channelId, threadRootId, signal }) {
        const r = await client.call(
          "interrupt",
          { pubkey, channelId, threadRootId },
          { signal, timeoutMs: 20000 },
        );
        return !!r.cancelled;
      },
      // Buzz's Stop for a top-level turn: no thread root names the channel's
      // own session, a DM's or Solo chat's one conversation.
      async interruptChannel({ pubkey, channelId, signal }) {
        const r = await client.call(
          "interrupt",
          { pubkey, channelId, threadRootId: null },
          { signal, timeoutMs: 20000 },
        );
        return !!r.cancelled;
      },
      instructions: {
        async get({ pubkey, signal }) {
          return (await client.call("instructions.get", { pubkey }, { signal }))
            .instructions;
        },
        async set({ pubkey, instructions, signal }) {
          await client.call(
            "instructions.set",
            { pubkey, instructions },
            { signal },
          );
        },
      },
      // Its Interests, watches and timers, as the app's Bestie check-ins
      // read and save them: Buzz's record shape, through the same RPCs as
      // Buzz's Attention tab. `expected` (slug → object as read, or null for
      // absent) makes a change apply only over what the app showed.
      attention: {
        async get({ pubkey, signal }) {
          const view = await client.call(
            "attention.view",
            { pubkey },
            { signal, timeoutMs: 30000 },
          );
          return {
            attention: view?.record?.attention ?? {},
            enabled: view?.enabled === true,
          };
        },
        async set({ pubkey, attention, expected, signal }) {
          await client.call(
            "attention.change",
            { pubkey, change: { attention, attentionExpected: expected } },
            { signal, timeoutMs: 60000 },
          );
        },
      },
      async remove({ pubkey, signal }) {
        await client.call("remove", { pubkey }, { signal });
      },
    },
  };

  ctx.agents.register({
    ...omarchyType,
    icon: CloudIcon,
    provider: selfHostedProvider,
    models: hostedModels,
    sessionControls: hostedSessions,
    savePick,
  });

  return { omarchyType, SettingsTab, Create, CreateConfiguration };
}
