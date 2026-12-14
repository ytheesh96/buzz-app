import { expect, it } from "vitest";
import type { RemoteMachineStatus } from "../../features/agents/remote-machines";
import { machineLinkLabel } from "./machine-link";

const online = (activeRoute?: "iroh" | "wss") =>
  ({ state: "online", activeRoute }) as RemoteMachineStatus;

it.each([
  ["iroh", "Private link"],
  ["wss", "Direct address"],
] as const)("an online machine over %s is on its %s", (route, label) => {
  expect(machineLinkLabel({}, online(route))).toBe(label);
});

it("says nothing until a check connects", () => {
  expect(machineLinkLabel({}, undefined)).toBeUndefined();
  expect(machineLinkLabel({}, { state: "checking" })).toBeUndefined();
  expect(machineLinkLabel({}, { state: "offline" })).toBeUndefined();
  expect(machineLinkLabel({}, online())).toBeUndefined();
});

it("marks an unverified machine's path, and says nothing while it is offline", () => {
  expect(machineLinkLabel({ unverified: true }, online("iroh"))).toBe(
    "Private link (unverified)",
  );
  expect(machineLinkLabel({ unverified: true }, undefined)).toBeUndefined();
  expect(
    machineLinkLabel({ unverified: true }, { state: "offline" }),
  ).toBeUndefined();
});
