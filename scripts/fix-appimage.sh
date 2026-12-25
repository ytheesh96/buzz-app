#!/usr/bin/env bash
# fix-appimage.sh — Remove infra libs from a Tauri-produced AppImage that crash
# on Mesa 25+ / GLib 2.88 distros (Ubuntu 26.04, Fedora 42+, etc.).
#
# Usage: fix-appimage.sh <path-to.AppImage>
#
# Set APPIMAGETOOL_RUNTIME_FILE to a pre-downloaded AppImage type2 runtime to
# avoid appimagetool fetching one from its mutable `continuous` tag (CI pins
# this; required for candidate builds).
#
# Root cause — three interlocking failures (upstream: https://github.com/tauri-apps/tauri/issues/15665):
#
#  1. EGL crash: linuxdeploy bundles libwayland-client.so.0 (1.22) alongside
#     the app. Mesa 25's libEGL calls the bundled version at runtime; the version
#     skew causes eglGetDisplay to return EGL_BAD_PARAMETER under Wayland, which
#     WebKitWebProcess treats as fatal and aborts before the window ever appears.
#
#  2. GStreamer crash: linuxdeploy's compiled AppRun.wrapped force-sets
#     GST_PLUGIN_SYSTEM_PATH_1_0 to $APPDIR/usr/lib/gstreamer-1.0 -- a dir the
#     bundler never populates (bundleMediaFramework is off, and we strip the
#     bundled libgst* core below to use the host's). Crucially, once that variable
#     is set it *replaces* GStreamer's compiled-in default search path rather than
#     adding to it, so the app finds ZERO plugins on every distro:
#     "GStreamer element appsink not found" kills the WebKitWebProcess and the
#     window never paints. An earlier revision of this script hid the failure on
#     Debian only by symlinking usr/lib/gstreamer-1.0 to the Debian multiarch dir
#     (/usr/lib/x86_64-linux-gnu/gstreamer-1.0); that symlink dangles on Arch and
#     Fedora, and the "safe fallback to default discovery" it assumed does not
#     exist -- a set GST_PLUGIN_SYSTEM_PATH_1_0 disables the default. A broken run
#     also poisons ~/.cache/gstreamer-1.0/registry.x86_64.bin.
#
#  3. WebKit helper mismatch (latent): the bundled WebKit helpers
#     (WebKitNetworkProcess/WebKitWebProcess) have RUNPATH=$ORIGIN only, and
#     linuxdeploy string-patches /usr -> ././ inside libwebkit2gtk so the helper
#     dir is resolved relative to the process cwd. AppRun's chdir($APPDIR/usr)
#     makes this work; any launch that bypasses AppRun (extracted-AppDir usage,
#     repack workflows, dbus/systemd activation with cwd=/) resolves the helpers
#     wrong -- spawning nothing, dying on unresolved bundled libs, or spawning
#     the system helpers -- and the window never appears.
#
# Fix: (a) remove the offending libs so the app uses the system copies (newer and
# ABI-compatible on any distro shipping glib >= 2.72 / Ubuntu 22.04+), and
# (b) install a launcher shim in front of the app binary that strips the
# bundle-pointing GST_PLUGIN_* overrides AppRun.wrapped injects, letting the host
# GStreamer resolve plugins via its own default path (correct on Debian, Arch, and
# Fedora alike). The shim has to run *after* AppRun.wrapped: the wrapper rewrites
# the variable last -- after every apprun-hook -- so any value set before it is
# discarded (verified empirically; a runtime GST_PLUGIN_SYSTEM_PATH_1_0 passed
# into the AppImage does not survive). No tauri.conf.json knob can do this --
# bundle.linux.appimage only exposes bundleMediaFramework, files (copy-only, no
# remove/symlink), and bundleXdgOpen.

# Adapted from block/buzz desktop-v0.5.25, desktop/scripts/fix-appimage.sh.
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: fix-appimage.sh <path-to.AppImage>" >&2
  exit 1
fi

if [[ ! -f "$1" ]]; then
  echo "Error: file not found: $1" >&2
  exit 1
fi

APPIMAGE_ABS="$(realpath "$1")"
APPIMAGE_NAME="$(basename "$APPIMAGE_ABS")"

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

echo "==> Extracting $APPIMAGE_NAME"
(cd "$WORKDIR" && APPIMAGE_EXTRACT_AND_RUN=1 "$APPIMAGE_ABS" --appimage-extract)

LIBDIR="$WORKDIR/squashfs-root/usr/lib"

# Newer linuxdeploy excludes libwayland-client itself (Tauri CLI 2.12.2).
# Validate the layout, not the presence of a library we want absent.
if [[ ! -d "$LIBDIR" ]]; then
  echo "Error: library directory not found: $LIBDIR — bundler layout changed; update fix-appimage.sh" >&2
  exit 1
fi

echo "==> Removing infra libs that conflict with system Mesa / GLib / GStreamer / systemd"
rm -f \
  "$LIBDIR"/libwayland-client.so* \
  "$LIBDIR"/libwayland-cursor.so* \
  "$LIBDIR"/libwayland-egl.so* \
  "$LIBDIR"/libwayland-server.so* \
  "$LIBDIR"/libglib-2.0.so* \
  "$LIBDIR"/libgio-2.0.so* \
  "$LIBDIR"/libgobject-2.0.so* \
  "$LIBDIR"/libgmodule-2.0.so* \
  "$LIBDIR"/libmount.so* \
  "$LIBDIR"/libblkid.so* \
  "$LIBDIR"/libselinux.so* \
  "$LIBDIR"/libsystemd.so* \
  "$LIBDIR"/libpcre2-8.so* \
  "$LIBDIR"/libgst*.so* \
  "$LIBDIR"/libzstd.so* \
  "$LIBDIR"/libelf.so* \
  "$LIBDIR"/libffi.so*

echo "==> Keeping WebKit's threads off real-time priority"
# WebKitGTK 2.52 asks RealtimeKit to make some threads real-time, which comes with
# a limit: 200 ms of CPU without sleeping, then the kernel sends SIGKILL. Such a
# thread can wait for WebKit's allocator lock by spinning, and on a busy machine it
# keeps the lock's holder off the CPU until Buzz is killed. WebKit removed both the
# real-time threads (bug 319535) and the spinning lock in 2.54. Until we bundle that,
# rename the D-Bus method it calls: RealtimeKit refuses, and WebKit carries on with
# normal threads, as on a system without RealtimeKit. 2.54 doesn't have the name.
realtime_renamed=
for lib in "$LIBDIR"/libjavascriptcoregtk-4.1.so*; do
  if [[ -f "$lib" && ! -L "$lib" ]] && grep -aq MakeThreadRealtimeWithPID "$lib"; then
    LC_ALL=C sed -i 's/MakeThreadRealtimeWithPID/MakeThreadRealtimeNotUsed/g' "$lib"
    realtime_renamed=1
  fi
done
if [[ -z "$realtime_renamed" ]]; then
  echo "WARNING: MakeThreadRealtimeWithPID not found in libjavascriptcoregtk-4.1 — WebKit's threads were NOT kept off real-time priority. Expected from WebKitGTK 2.54 on (then remove this step); with an older one, Buzz can be killed on a busy machine: update fix-appimage.sh" >&2
fi

echo "==> Installing GStreamer launcher shim on the app binary"
# AppRun.wrapped force-sets GST_PLUGIN_SYSTEM_PATH_1_0 (and the 0.10-era
# GST_PLUGIN_SYSTEM_PATH) to $APPDIR/usr/lib/gstreamer-1.0 — a dir we bundle no
# plugins into. Because a set path *replaces* GStreamer's default instead of
# extending it, the app finds zero plugins on any distro and WebKit aborts. The
# wrapper rewrites the variable after every apprun-hook, so the only place to undo
# it is a shim between AppRun.wrapped and the real binary. First confirm the
# wrapper still injects the override; if a tauri/linuxdeploy bump drops it, the
# shim becomes a harmless no-op, but we want a human to re-verify rather than
# silently ship — so fail loudly.
APPRUN_WRAPPED="$WORKDIR/squashfs-root/AppRun.wrapped"
if ! grep -aq "GST_PLUGIN_SYSTEM_PATH_1_0" "$APPRUN_WRAPPED"; then
  echo "Error: AppRun.wrapped is missing or no longer references GST_PLUGIN_SYSTEM_PATH_1_0 — GStreamer path injection changed; re-verify fix-appimage.sh" >&2
  exit 1
fi

APP_BIN="$WORKDIR/squashfs-root/usr/bin/Buzz"
if [[ ! -f "$APP_BIN" ]]; then
  echo "Error: app binary usr/bin/Buzz not found — bundler layout changed; update fix-appimage.sh" >&2
  exit 1
fi
if [[ -e "$APP_BIN.bin" ]]; then
  echo "Error: usr/bin/Buzz.bin already exists — shim already installed?" >&2
  exit 1
fi

# A libdbus compiled into the app binary (a crate's `vendored` feature) exports
# dbus_* symbols that override the bundled libdbus-1.so.3 for GTK's AT-SPI bridge,
# for every function except dbus_server_*. Then any AT-SPI client that opens a
# direct connection (a screen reader, a dictation app) makes Buzz segfault. Count
# with awk, not `grep -q`: under pipefail an early grep exit fails nm with SIGPIPE.
dbus_exports="$(nm -D --defined-only "$APP_BIN" | awk '$3 ~ /^dbus_/' | wc -l)"
if [[ "$dbus_exports" -ne 0 ]]; then
  echo "Error: usr/bin/Buzz exports $dbus_exports dbus_* symbols (a vendored libdbus) — they break GTK's AT-SPI bridge; link the system libdbus instead" >&2
  exit 1
fi

# The real binary moves aside; Buzz becomes a shim AppRun.wrapped execs.
mv "$APP_BIN" "$APP_BIN.bin"
cat > "$APP_BIN" <<'SHIM'
#!/usr/bin/env bash
# GStreamer shim installed by scripts/fix-appimage.sh.
#
# linuxdeploy's AppRun.wrapped force-sets GST_PLUGIN_SYSTEM_PATH_1_0 to an empty
# in-bundle dir ($APPDIR/usr/lib/gstreamer-1.0). A set path *replaces* the host's
# default GStreamer search path, so the app finds zero plugins and WebKit aborts
# (blank window). Drop the bundle-pointing GST_PLUGIN_* overrides so the system
# GStreamer — which we use, having removed the bundled core libs — resolves
# plugins via its own default path on any distro. Values that don't point into
# this AppImage are the user's own and are preserved.
here="$(dirname "$(readlink -f "$0")")"
appdir="$(readlink -f "$here/../..")"
for var in GST_PLUGIN_SYSTEM_PATH_1_0 GST_PLUGIN_SYSTEM_PATH \
           GST_PLUGIN_PATH_1_0 GST_PLUGIN_PATH \
           GST_PLUGIN_SCANNER GST_PLUGIN_SCANNER_1_0; do
  val="${!var-}"
  if [[ -n "$val" && "$val" == *"$appdir/"* ]]; then
    unset "$var"
  fi
done
# Work around WebKitGTK AT-SPI ActiveDescendantChanged null-pointer crash when
# session accessibility is enabled (e.g. Superwhisper sets NO_AT_BRIDGE=0).
# Preserve any explicit caller override; remove once WebKitGTK fixes the crash.
if [[ -z "${WEBKIT_A11Y_BUS_ADDRESS+x}" ]]; then
  export WEBKIT_A11Y_BUS_ADDRESS=unix:path=/nonexistent
fi
# Two workarounds for Apple's graphics chips; neither replaces what the caller set.
# The chip's name in the device tree says it: the kernel driver's name isn't the
# same everywhere.
_buzz_apple_gpu=
for _buzz_uevent in /sys/class/drm/*/device/uevent; do
  if [[ -r "$_buzz_uevent" && "$(<"$_buzz_uevent")" == *=apple,agx-* ]]; then
    _buzz_apple_gpu=1
    break
  fi
done 2>/dev/null
if [[ -n "$_buzz_apple_gpu" ]]; then
  # Mesa's own threading makes WebKit's graphics memory grow without end. Remove
  # once Mesa fixes the growth.
  if [[ -z "${GALLIUM_THREAD+x}" ]]; then
    export GALLIUM_THREAD=0
  fi
  # The hardware video decoder pads the picture's height (1080 to 1088), and
  # GStreamer and WebKit then look for the colours in the wrong place: green video,
  # or a crash. Decode in software if GStreamer's libav plugin is there; if not,
  # keep video off WebKit's GL path, which is slower. A caller who ranks decoders
  # has chosen how video plays, so leave it all alone then. Remove once 1080p
  # H.264, HEVC and VP9 play right without this.
  if [[ -z "${GST_PLUGIN_FEATURE_RANK+x}" ]]; then
    if [[ -r /usr/lib/gstreamer-1.0/libgstlibav.so ||
          -r /usr/lib64/gstreamer-1.0/libgstlibav.so ||
          -r /usr/lib/aarch64-linux-gnu/gstreamer-1.0/libgstlibav.so ]]; then
      export GST_PLUGIN_FEATURE_RANK=v4l2slh264dec:NONE,v4l2slh265dec:NONE,v4l2slvp9dec:NONE
    else
      export GST_PLUGIN_FEATURE_RANK=v4l2slvp9dec:NONE
      if [[ -z "${WEBKIT_GST_DISABLE_GL_SINK+x}" ]]; then
        export WEBKIT_GST_DISABLE_GL_SINK=1
      fi
    fi
  fi
fi
exec -a "Buzz" "$here/Buzz.bin" "$@"
SHIM
chmod +x "$APP_BIN"

# linuxdeploy also rewrote where WebKit looks for bubblewrap, to usr/bin in
# here. Point that at the system's: it may need a system profile or setuid bit
# that a bundled copy wouldn't have. Mini apps use it.
ln -s /usr/bin/bwrap "$WORKDIR/squashfs-root/usr/bin/"

echo "==> Repacking AppImage"
: "${APPIMAGETOOL_RUNTIME_FILE:?Set a checksum-verified AppImage type2 runtime}"
APPIMAGE_EXTRACT_AND_RUN=1 ARCH="$(uname -m)" appimagetool \
  --runtime-file "$APPIMAGETOOL_RUNTIME_FILE" \
  "$WORKDIR/squashfs-root" "$APPIMAGE_ABS"

echo "==> Done: $APPIMAGE_ABS"
