// "What <agent> can do", at the top of a self-hosted agent's Settings tab: the
// switches that give it tools on its machine. Attention's is this plugin's
// own; the others come from their plugins (panel-rows.js). Each one restarts
// the agent, so while one is being switched the others wait.

import { InlineHeader } from "../../shared/design-system/ui/Header";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
import { usePanelRows } from "./panel-rows.js";
import { isTooOld, plainProblem } from "./problems.js";

/**
 * One switch: `checked` is undefined until the machine says; `unavailable` is
 * why it can't be turned on here, in place of a switch that would do nothing.
 */
export function createAbilityRow({ React }) {
  const h = React.createElement;
  return function AbilityRow({
    label,
    description,
    checked,
    unavailable,
    error,
    busy,
    disabled,
    agentName,
    onRetry,
    onChange,
  }) {
    if (checked === undefined || (unavailable && !checked)) {
      const problem = !unavailable && error;
      return h(PreferenceRow, {
        title: label,
        subtitle: unavailable || (problem ? plainProblem(problem) : "Loading…"),
        trailing:
          // An older buzz-host answers the same again.
          problem && !isTooOld(problem)
            ? h(
                Button,
                {
                  size: "sm",
                  "aria-label": `Retry ${label}`,
                  onClick: onRetry,
                },
                "Retry",
              )
            : undefined,
      });
    }
    return h(SwitchPreferenceRow, {
      label,
      description: busy ? `Restarting ${agentName}…` : description,
      checked,
      disabled: disabled || busy,
      onCheckedChange: onChange,
      feedback:
        error &&
        h(
          "p",
          { role: "alert", className: "m-0 text-caption text-danger" },
          plainProblem(error),
        ),
    });
  };
}

/**
 * Reads one ability and switches it: `read(signal)` resolves the machine's
 * answer (with `enabled`), `write(enabled)` switches it and restarts the
 * agent. `lock` keeps the other switches still meanwhile.
 */
export function useAbility(React, { read, write, lock }) {
  const [state, setState] = React.useState({
    info: undefined,
    error: "",
    busy: false,
  });
  const patch = (next) => setState((now) => ({ ...now, ...next }));
  const refresh = React.useCallback(
    async (signal) => {
      try {
        const info = await read(signal);
        if (!signal?.aborted) patch({ info, error: "" });
      } catch (e) {
        if (!signal?.aborted) patch({ error: String(e?.message ?? e) });
      }
    },
    [read],
  );
  React.useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);
  const change = async (enabled) => {
    patch({ busy: true, error: "" });
    lock(true);
    try {
      await write(enabled);
      // Switched, whatever the read below says: the machine may not answer
      // while the agent restarts.
      setState((now) => ({ ...now, info: { ...now.info, enabled } }));
      try {
        patch({ info: await read() });
      } catch {
        // Kept as switched.
      }
    } catch (e) {
      patch({ error: String(e?.message ?? e) });
    } finally {
      patch({ busy: false });
      lock(false);
    }
  };
  return { ...state, refresh, change };
}

export function createAbilities({ React, client }) {
  const h = React.createElement;
  const AbilityRow = createAbilityRow({ React });
  // The agents with a switch being changed, kept here so both tabs know.
  const switching = new Set();
  const listeners = new Set();
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const setSwitching = (pubkey, on) => {
    if (on) switching.add(pubkey);
    else switching.delete(pubkey);
    for (const listener of [...listeners]) listener();
  };

  /** Whether one of the agent's switches is being changed. Its machine writes
   * the agent's settings back then, which would undo a save. */
  const useSwitching = (pubkey) =>
    React.useSyncExternalStore(subscribe, () => switching.has(pubkey));

  /** Attention's switch. */
  function WatchRow({ agent, locked, lock }) {
    const { pubkey } = agent;
    const read = React.useCallback(
      (signal) =>
        client.call("attention.view", { pubkey }, { signal, timeoutMs: 30000 }),
      [pubkey],
    );
    const ability = useAbility(React, {
      read,
      write: (enabled) =>
        client.call("attention.set", { pubkey, enabled }, { timeoutMs: 90000 }),
      lock,
    });
    return h(AbilityRow, {
      label: "Watch and check in",
      description: "Wakes up for new messages or on a schedule.",
      checked: ability.info && ability.info.enabled === true,
      error: ability.error,
      busy: ability.busy,
      disabled: locked,
      agentName: agent.name || "the agent",
      onRetry: () => void ability.refresh(),
      onChange: (enabled) => void ability.change(enabled),
    });
  }

  /** `access`: what this app may do on the agent's machine (see type.js);
   * `saving`: its settings are being saved, so the switches wait. */
  function Abilities({ agent, access, saving = false }) {
    const rows = usePanelRows(React, client.panelRows, "settings");
    const locked = useSwitching(agent.pubkey) || saving;
    const name = agent.name || "this agent";
    const lock = (on) => setSwitching(agent.pubkey, on);
    const props = { agent, access, locked, lock };
    return h(
      "section",
      { "aria-label": `What ${name} can do` },
      h(InlineHeader, { title: `What ${name} can do` }),
      h(
        SettingsGroup,
        null,
        h(WatchRow, props),
        ...rows.map(({ id, component }) => h(component, { key: id, ...props })),
      ),
      h(
        "p",
        { className: "m-0 mt-2 text-caption text-subtle" },
        `Turning any of these on or off restarts ${name}.`,
      ),
    );
  }

  return { Abilities, useSwitching };
}
