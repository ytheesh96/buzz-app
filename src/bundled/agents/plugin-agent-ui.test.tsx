// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { Context } from "../../plugins/author";
import { pluginAgentUi } from "./plugin-agent-ui";

afterEach(cleanup);

const connecting = { status: "connecting" };
const offlineRelay = {
  subscribe: () => () => {},
  snapshot: () => connecting,
} as unknown as Context["relay"];

it("exposes the Attention tab's controls for a plugin's agent tab", () => {
  const ui = pluginAgentUi(offlineRelay);
  for (const name of [
    "Switch",
    "EmptyState",
    "ProfileAvatar",
    "AttentionSonar",
  ] as const)
    expect(ui[name], name).toBeTypeOf("function");
  expect(Object.isFrozen(ui.Menu)).toBe(true);
  for (const part of [
    "Root",
    "Trigger",
    "Popup",
    "Item",
    "Group",
    "GroupLabel",
    "Separator",
  ] as const)
    expect(ui.Menu[part], part).toBeTruthy();
  expect(Object.isFrozen(ui.icons)).toBe(true);
  expect(ui.icons.CaretRightIcon).toBeTruthy();
});

it("ProfileAvatar falls back to the name's initial until the relay is ready", () => {
  const { ProfileAvatar } = pluginAgentUi(offlineRelay);
  const { container } = render(
    <ProfileAvatar pubkey={"a".repeat(64)} name="Octopus" agent />,
  );
  expect(container.textContent).toContain("O");
  expect(container.querySelector("img")).toBeNull();
});
