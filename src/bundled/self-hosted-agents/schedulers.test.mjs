// Self-hosted Agents: today's blocked runtime-scheduler attempts (#2). There is
// no switch to allow them (owner decision 2026-12-12).
import { test } from "vitest";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as schedulers from "./schedulers.js";
import { formatDenials, RuntimeSchedulerRows } from "./schedulers.js";
import { pluginSource } from "./test-helpers.mjs";

test("no runtime scheduler switch is offered anywhere in the plugin", () => {
  assert.equal("schedulersOffered" in schedulers, false);
  assert.equal("SCHEDULERS_TITLE" in schedulers, false);
  assert.doesNotMatch(
    pluginSource("self-hosted-agents"),
    /allowRuntimeSchedulers|Allow runtime schedulers/,
  );
});

test("the Settings row only names blocked attempts", () => {
  const ui = {
    PreferenceRow: ({ title, subtitle }) =>
      React.createElement("p", null, `${title}: ${subtitle}`),
  };
  assert.equal(RuntimeSchedulerRows({ React, ui, denials: null }), null);
  assert.equal(
    renderToStaticMarkup(
      React.createElement(RuntimeSchedulerRows, {
        React,
        ui,
        denials: { tools: { schedule: { count: 2 } } },
      }),
    ),
    "<p>Runtime schedulers: Blocked today: schedule ×2.</p>",
  );
});

test("today's blocked attempts read as one line", () => {
  assert.equal(formatDenials(null), "");
  assert.equal(formatDenials({ tools: {} }), "");
  assert.equal(
    formatDenials({
      tools: {
        CronCreate: { count: 3 },
        schedule: { count: 1 },
        x: { count: 0 },
      },
    }),
    "Blocked today: CronCreate ×3, schedule ×1.",
  );
});
