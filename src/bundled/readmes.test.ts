import { expect, it } from "vitest";
import { orgPlugins } from "./org";
import { bundledReadmes } from "./readmes";

it("ships a Getting started guide for all three org plugins", () => {
  expect(orgPlugins).toHaveLength(3);
  for (const { manifest } of orgPlugins) {
    const guide = bundledReadmes.get(manifest.id) ?? "";
    expect(guide.split("\n")[0], manifest.id).toBe(`# ${manifest.name}`);
    expect(guide, `${manifest.id} guide`).toContain("\n## Getting started\n");
  }
});
