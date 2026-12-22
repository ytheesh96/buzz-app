// Runtime schedulers (issues #1, #2): today's blocked attempts, for the
// Settings tab. There is no per-agent switch (owner decision 2026-12-12):
// Claude's own timers are allowed and shown under Attention → Scheduled wake-ups.

/** `settings.get`'s `schedulerDenials` as one line ("" when nothing was blocked today). */
export function formatDenials(summary) {
  const tools = Object.entries(summary?.tools ?? {}).filter(
    ([, slot]) => Number(slot?.count) > 0,
  );
  if (!tools.length) return "";
  return `Blocked today: ${tools.map(([tool, slot]) => `${tool} ×${slot.count}`).join(", ")}.`;
}

/** Buzz agentUi row naming today's blocked attempts, or nothing. */
export function RuntimeSchedulerRows({ React, ui, denials }) {
  const line = formatDenials(denials);
  return line
    ? React.createElement(ui.PreferenceRow, {
        title: "Blocked schedulers",
        subtitle: line,
      })
    : null;
}
