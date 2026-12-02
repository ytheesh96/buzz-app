# Host Sharing

Retired.

Sharing a machine moved to Buzz's **Machines** page: open a machine card and
choose **Share** to invite a community member, set their limits, or remove
them. Self-hosted Agents provides that dialog's data, so this plugin no longer
adds anything. It stays installable so existing setups keep loading; you can
turn it off.

---

## Install from Git (other Buzz builds)

1. Open **Settings → Plugins → Add from Git**.
2. Enter repository `https://github.com/ytheesh96/buzz-app.git` and folder
   `plugins/sharing`.
3. Enable **Host Sharing**.

> This folder is synced from `buzz-host` via `tools/sync-public-plugin.sh` with private host defaults scrubbed. Do not edit `plugin.js` directly here.
