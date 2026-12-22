import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const script = fileURLToPath(
  new URL("./check-app-foundations.mjs", import.meta.url),
);

it("skips // comments in plain JS screens, but not the code around them", () => {
  const dir = mkdtempSync(join(tmpdir(), "foundations-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  writeFileSync(
    join(dir, "screen.js"),
    [
      "// Kept for old hosts (#118), and don't drop it",
      "const a = 1; // See (#119)",
      'const b = ["https://example.org", "#123456"];',
      "const c = `",
      '  https://example.org "#abcdef"`;',
    ].join("\n"),
  );
  const { stderr, status } = spawnSync(process.execPath, [script, dir], {
    encoding: "utf8",
  });
  expect(stderr.trim().split("\n")).toEqual([
    'screen.js:3: literal color: "#123456',
    'screen.js:5: literal color: "#abcdef',
  ]);
  expect(status).toBe(1);
});
