import { expect, it } from "vitest";
import type { RemoteMachineStatus } from "../../features/agents/remote-machines";
import { machineLinkLabel } from "./machine-link";

const online = (activeRoute?: "iroh" | "wss") =>
  ({ state: "online", activeRoute }) as RemoteMachineStatus;

it.each([
  ["iroh", "Private link"],
  ["wss", "Public internet"],
] as const)("an online machine over %s is on the %s", (route, label) => {
  expect(machineLinkLabel({}, online(route))).toBe(label);
});

it("says nothing until a check connects", () => {
  expect(machineLinkLabel({}, undefined)).toBeUndefined();
  expect(machineLinkLabel({}, { state: "checking" })).toBeUndefined();
  expect(machineLinkLabel({}, { state: "offline" })).toBeUndefined();
  expect(machineLinkLabel({}, online())).toBeUndefined();
});

it("an unverified machine is unverified whichever way it connects", () => {
  expect(machineLinkLabel({ unverified: true }, online("iroh"))).toBe(
    "Unverified",
  );
  expect(machineLinkLabel({ unverified: true }, undefined)).toBe("Unverified");
});
