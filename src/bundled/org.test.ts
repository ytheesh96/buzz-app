import { afterEach, expect, it, vi } from "vitest";
import * as connectors from "../../plugins/connectors/plugin.js";
import * as orchestrator from "../../plugins/orchestrator/plugin.js";
import * as remoteAgents from "../../plugins/remote-agents/plugin.js";
import * as sharing from "../../plugins/sharing/plugin.js";
import * as viewport from "../../plugins/viewport/plugin.js";
import { bundledPlugins } from ".";
import { bundledIcons } from "./icons";
import { orgPlugins } from "./org";
import { bundledReadmes } from "./readmes";

afterEach(() => {
  vi.doUnmock("./org.json");
  vi.resetModules();
});

it("bundles all five self-hosted plugins after the rest with exact defaults", () => {
  expect(
    orgPlugins.map(({ manifest, enabledByDefault }) => [
      manifest.id,
      manifest.name,
      enabledByDefault,
    ]),
  ).toEqual([
    ["local.buzz-host", "Self-hosted Agents", true],
    ["local.buzz-host.sharing", "Host Sharing", false],
    ["local.buzz-host.orchestrator", "Orchestrator", true],
    ["local.buzz-host.connectors", "Connectors", true],
    ["local.buzz-host.viewport", "Viewport", true],
  ]);
  expect(
    orgPlugins.some(
      ({ manifest }) => manifest.id === "local.buzz-host.hive-watch",
    ),
  ).toBe(false);
  expect(
    bundledPlugins.slice(bundledPlugins.length - orgPlugins.length),
  ).toEqual(orgPlugins);
});

it("maps only Self-hosted Agents through its provider and ships categorized icons and READMEs", () => {
  const byId = new Map(
    orgPlugins.map((plugin) => [plugin.manifest.id, plugin]),
  );
  expect(byId.get("local.buzz-host")?.module).not.toBe(remoteAgents);
  expect(byId.get("local.buzz-host.sharing")?.module).toBe(sharing);
  expect(byId.get("local.buzz-host.orchestrator")?.module).toBe(orchestrator);
  expect(byId.get("local.buzz-host.connectors")?.module).toBe(connectors);
  expect(byId.get("local.buzz-host.viewport")?.module).toBe(viewport);

  const expectedHeadings: Record<string, string[] | null> = {
    "local.buzz-host": [
      "## Getting started",
      "## What it adds",
      "## Companion plugins",
    ],
    // Retired: its README only points to the Machines page.
    "local.buzz-host.sharing": null,
    "local.buzz-host.orchestrator": ["## Getting started", "## What it adds"],
    "local.buzz-host.connectors": [
      "## Getting started",
      "## What it adds",
      "## Secrets",
      "## When changes apply",
      "## Limits (for now)",
    ],
    "local.buzz-host.viewport": ["## Getting started", "## What it adds"],
  };
  for (const { manifest } of orgPlugins) {
    expect(manifest.discovery?.category, `${manifest.id} category`).toBe(
      manifest.id === "local.buzz-host" ? "agents" : "agent-tools",
    );
    expect(bundledIcons.get(manifest.id), `${manifest.id} icon`).toBeTruthy();
    const [guide = ""] = (bundledReadmes.get(manifest.id) ?? "").split(
      "\n---\n",
    );
    expect(guide.split("\n")[0], `${manifest.id} readme title`).toBe(
      `# ${manifest.name}`,
    );
    expect(guide.match(/^## .*/gm), `${manifest.id} readme headings`).toEqual(
      expectedHeadings[manifest.id],
    );
  }
});

it("leaves out a plugin org.json lists without code in org.ts", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.resetModules();
  vi.doMock("./org.json", () => ({
    default: [
      {
        manifest: { id: "org.example", name: "Example", apiVersion: 1 },
        enabledByDefault: true,
      },
    ],
  }));
  expect((await import("./org")).orgPlugins).toEqual([]);
  expect(error).toHaveBeenCalledWith(
    "Organization plugin org.example has no code in org.ts",
  );
  error.mockRestore();
});
