import { expect, it } from "vitest";
import { bundledPlugins } from ".";
import { orgPlugins } from "./org";
import { bundledReadmes } from "./readmes";

it("opens every built-in bundled plugin's README with the same short Getting started guide", () => {
  // An organization's build may bundle plugins without one (org.ts).
  for (const { manifest } of bundledPlugins.filter(
    (plugin) => !orgPlugins.includes(plugin),
  )) {
    // Specs and other contributor material may follow the first rule.
    const [guide = ""] = (bundledReadmes.get(manifest.id) ?? "").split(
      "\n---\n",
    );
    expect(guide.split("\n")[0], manifest.id).toBe(`# ${manifest.name}`);
    expect(guide.match(/^## .*/gm), manifest.id).toEqual([
      "## Getting started",
    ]);
  }
});

it("ships a Getting started guide and public install instructions for all three org plugins", () => {
  expect(orgPlugins).toHaveLength(3);
  for (const { manifest } of orgPlugins) {
    const readme = bundledReadmes.get(manifest.id) ?? "";
    const [guide = "", install = ""] = readme.split("\n---\n");
    expect(guide.split("\n")[0], manifest.id).toBe(`# ${manifest.name}`);
    expect(guide, `${manifest.id} guide`).toContain("\n## Getting started\n");
    expect(install, `${manifest.id} install guide`).toContain(
      "## Install from Git (other Buzz builds)",
    );
  }
});
