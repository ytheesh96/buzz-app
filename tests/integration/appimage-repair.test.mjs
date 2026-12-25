import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

// Execute the production repair script. Only AppImage extraction/repacking is
// synthetic: this proves byte restoration and failure gates, not ELF/GUI behavior.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "buzz-appimage-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["scripts", "tools"]) mkdirSync(join(root, name));
  copyFileSync(
    new URL("../../scripts/fix-appimage.sh", import.meta.url),
    join(root, "scripts/fix-appimage.sh"),
  );
  const extracted = join(root, "extracted");
  mkdirSync(join(extracted, "usr/lib"), { recursive: true });
  writeFileSync(join(extracted, "usr/lib/libwayland-client.so.0"), "fixture");
  writeFileSync(join(extracted, "usr/lib/libglib-2.0.so.0"), "fixture");
  writeFileSync(join(extracted, "usr/lib/libwebkit2gtk-4.1.so.0"), "fixture");
  writeFileSync(
    join(extracted, "usr/lib/libjavascriptcoregtk-4.1.so.0"),
    "\0MakeThreadRealtimeWithPID\0",
  );
  writeFileSync(
    join(extracted, "AppRun.wrapped"),
    "GST_PLUGIN_SYSTEM_PATH_1_0",
  );
  mkdirSync(join(extracted, "usr/bin"));
  writeFileSync(join(extracted, "usr/bin/Buzz"), "fixture app");
  const image = join(root, "fixture.AppImage");
  writeFileSync(
    image,
    '#!/bin/sh\nset -eu\ntest "$1" = --appimage-extract\ncp -a "$FIXTURE_EXTRACTED" squashfs-root\n',
    { mode: 0o755 },
  );
  // Exercise a spaced executable path even when the host Node path has none.
  const node = join(root, "tools/node with spaces");
  symlinkSync(process.execPath, node);
  writeFileSync(
    join(root, "tools/appimagetool"),
    `#!/bin/sh
exec "$FIXTURE_NODE" - "$@" <<'NODE'
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.equal(process.argv[2], '--runtime-file');
assert.equal(process.argv[3], process.env.APPIMAGETOOL_RUNTIME_FILE);
fs.cpSync(process.argv[4], process.env.FIXTURE_REPACKED, { recursive: true });
NODE
`,
    { mode: 0o755 },
  );
  // The fixture app is no ELF file, so it exports nothing.
  writeFileSync(join(root, "tools/nm"), "#!/bin/sh\n", { mode: 0o755 });
  const repacked = join(root, "repacked");
  const run = () =>
    spawnSync("bash", [join(root, "scripts/fix-appimage.sh"), image], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        PATH: `${join(root, "tools")}:${dirname(process.execPath)}:${process.env.PATH}`,
        FIXTURE_NODE: node,
        FIXTURE_EXTRACTED: extracted,
        FIXTURE_REPACKED: repacked,
        APPIMAGETOOL_RUNTIME_FILE: join(root, "pinned-runtime"),
      },
    });
  return { extracted, repacked, run };
}

for (const wayland of ["bundled", "excluded by linuxdeploy"]) {
  test(`AppImage repair fixes libraries and installs the launch shim with Wayland ${wayland}`, (t) => {
    const f = fixture(t);
    if (wayland === "excluded by linuxdeploy")
      rmSync(join(f.extracted, "usr/lib/libwayland-client.so.0"));
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    for (const library of ["libwayland-client.so.0", "libglib-2.0.so.0"])
      assert.equal(existsSync(join(f.repacked, "usr/lib", library)), false);
    assert.equal(
      readFileSync(join(f.repacked, "usr/lib/libwebkit2gtk-4.1.so.0"), "utf8"),
      "fixture",
    );
    assert.equal(
      readFileSync(join(f.repacked, "usr/bin/Buzz.bin"), "utf8"),
      "fixture app",
    );
    // Without it WebKit's sandbox, and so every mini app, can't start.
    assert.equal(
      readlinkSync(join(f.repacked, "usr/bin/bwrap")),
      "/usr/bin/bwrap",
    );
    assert.equal(
      readFileSync(
        join(f.repacked, "usr/lib/libjavascriptcoregtk-4.1.so.0"),
        "utf8",
      ),
      "\0MakeThreadRealtimeNotUsed\0",
    );
    assert.doesNotMatch(result.stderr, /WARNING/);
  });
}

const APPLE =
  "DRIVER=gpu\nOF_NAME=gpu\nOF_COMPATIBLE_0=apple,agx-t8103\nOF_COMPATIBLE_N=1\n";
const APPLE_SCREEN =
  "DRIVER=apple-drm\nOF_COMPATIBLE_0=apple,display-subsystem\nOF_COMPATIBLE_N=1\n";
const PC = "DRIVER=i915\nPCI_CLASS=30000\nPCI_ID=8086:3E9B\n";
for (const [name, cards, set, expected] of [
  ["Apple graphics", { card0: APPLE_SCREEN, card1: APPLE }, undefined, "0"],
  ["an Apple screen alone", { card0: APPLE_SCREEN }, undefined, "unset"],
  ["other graphics", { card0: PC }, undefined, "unset"],
  ["Apple graphics and a chosen value", { card0: APPLE }, "1", "1"],
  ["Apple graphics and a chosen empty value", { card0: APPLE }, "", ""],
  // A folder where the file should be passes for readable, even for root.
  ["graphics that can't be read", { card0: null }, undefined, "unset"],
  [
    "graphics that can't be read before Apple's",
    { card0: null, card1: APPLE },
    undefined,
    "0",
  ],
  ["no graphics listed", {}, undefined, "unset"],
])
  test(`the launch shim starts Buzz with the right Mesa threading on ${name}`, (t) => {
    const f = fixture(t);
    const app = join(f.extracted, "usr/bin/Buzz");
    writeFileSync(
      app,
      '#!/bin/sh\nprintf "%s|%s" "$(printenv GALLIUM_THREAD || echo unset)" "$*"\n',
    );
    chmodSync(app, 0o755);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const drm = join(f.repacked, "drm");
    for (const [card, uevent] of Object.entries(cards)) {
      const file = join(drm, card, "device/uevent");
      mkdirSync(uevent === null ? file : dirname(file), { recursive: true });
      if (uevent !== null) writeFileSync(file, uevent);
    }
    const shim = join(f.repacked, "usr/bin/Buzz");
    const text = readFileSync(shim, "utf8");
    assert.ok(text.includes(" /sys/class/drm/*/"));
    writeFileSync(
      shim,
      text.replace(" /sys/class/drm/*/", ` ${JSON.stringify(drm)}/*/`),
    );
    const { GALLIUM_THREAD: _, ...env } = process.env;
    const started = spawnSync(shim, ["one", "two"], {
      encoding: "utf8",
      timeout: 10_000,
      env: set === undefined ? env : { ...env, GALLIUM_THREAD: set },
    });
    assert.equal(started.status, 0, started.stderr);
    assert.equal(started.stdout, `${expected}|one two`);
    assert.equal(started.stderr, "");
  });

test("AppImage repair warns when WebKit no longer has the real-time method name", (t) => {
  const f = fixture(t);
  writeFileSync(
    join(f.extracted, "usr/lib/libjavascriptcoregtk-4.1.so.0"),
    "fixture",
  );
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WARNING: MakeThreadRealtimeWithPID not found/);
});

test("AppImage repair refuses a missing library directory before repack", (t) => {
  const f = fixture(t);
  rmSync(join(f.extracted, "usr/lib"), { recursive: true });
  assert.notEqual(f.run().status, 0);
  assert.equal(existsSync(f.repacked), false);
});

test("AppImage repair refuses a missing app executable before repack", (t) => {
  const f = fixture(t);
  rmSync(join(f.extracted, "usr/bin/Buzz"));
  assert.notEqual(f.run().status, 0);
  assert.equal(existsSync(f.repacked), false);
});
