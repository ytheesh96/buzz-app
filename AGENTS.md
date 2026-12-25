# Instructions for agents

[CONTRIBUTING.md](CONTRIBUTING.md) has setup, commands and the source layout.
These rules add what agents need on top of it.

## How to work

- Every PR must leave a functioning main, we can release at any time. So make
  PRs the smallest complete change that solves the task.
- Run focused tests for what you changed. The git hooks own formatting, lint,
  type checks and related tests, and CI runs everything. Run a full suite
  locally only when asked or to reproduce a CI failure.
- To reproduce or record UI behavior, use the headless browser fixture in
  `tests/browser/` with video on. Don't launch native desktop builds unless the
  human asks.

## Worktrees

Create every worktree from a freshly fetched main, then bootstrap it before
doing anything else:

```sh
git fetch origin main
git worktree add <path> -b <branch> origin/main
<path>/scripts/bootstrap-worktree.sh <absolute path of the checkout you came from>
```

Never use `git stash`; worktrees share one stash list.

## Product rules

- **Plugins first.** A new public feature that fits the plugin API starts as a
  plugin in [buzz-plugins](https://github.com/block/buzz-plugins). Bundling a
  plugin here needs a core maintainer's agreement each time. When changing a
  shipped plugin's default, follow [plugin defaults](docs/plugin-defaults.md).
  [Plugin API design](docs/plugin-api-design.md) says what belongs in core.
- **Plugin API.** When a plugin needs something the API can't do, add the
  smallest generic host capability in its own PR, and keep the feature in the
  plugin. Name and document it by what the host does (a row control, a message
  action, a slot), never by one plugin's concept, unless the host already has
  it. The plugin owns wording, policy and when things show. Make a slot that
  several plugins could want a keyed list, ship a capability marker and a guide
  entry, and name a second plausible consumer in the PR. Reviewers treat a
  plugin-specific host API as a blocking finding.
- **Help guide.** When a change makes a significant product change, update
  [the help guide](docs/buzz-help.md). Agents answer product questions from it,
  so keep it short.
- **Beta → Stable.** A change shipped to Beta must let the current Stable build
  open, read, and safely use the same persisted app data. For each affected
  store and migration, verify that Beta can use data written by Stable and that
  Stable can use data written by Beta. Include ordinary writes and, where
  relevant, offline use and restart. Keep schemas and writes compatible, or
  wait for Stable to ship the required reader or migration before Beta writes
  the new format.
- **UI.** Read the [design guide](src/shared/design-system/DESIGN.md) before
  any UI change. Use shared components, tokens and Tabler icons from
  `src/shared/design-system/icons`; don't restyle shared controls locally.
  For panels opened from conversations, see
  [Inline panel sheets](src/shared/design-system/DESIGN.md#inline-panel-sheets).
- **Hosts.** Product logic lives once in `src/features/`. The desktop and
  browser hosts own only I/O and secrets.
- **Relay load.** Every client reconnects at once after a relay restart, so
  design relay paths for the whole fleet.
- **Agent tools.** The tools in `src/buzz-mcp/` are the reference interface for
  every Buzz agent, local and remote, so change them deliberately. Prefer many
  small tools with real schemas to one tool with an action argument, and put
  guidance that spans tools in the server instructions, not tool descriptions.
- **Information flow.** Before planning a change to who can add an agent to a
  channel, an agent's channel role, DMs that include an agent, what an agent
  publishes, channel visibility or admission rules, or tools that let an agent
  act with its owner's authority, read block/buzz's [`VISION_INFORMATION_FLOW.md`](https://github.com/block/buzz/blob/main/VISION_INFORMATION_FLOW.md) and follow it.

## Tests

Tests cost time on every push, in CI and in every agent's context. Keep a test
only if it would pass after a clean rewrite with the same behavior, and its
failure would mean a real break: a broken contract (wire formats, saved data
and migrations, permissions, data loss) or something a user would see.

Don't write these, and delete them when you find them:

- How the UI looks: colors, sizes, spacing, classes, computed styles. Test what
  the user can do and see.
- Which internal functions ran, with what arguments, or in what order. Check
  calls only at real boundaries (relay, network, OS, storage).
- Source text, imports, structure or exact copy.
- Tests that mostly check their own mocks.
- Near-identical cases, or a behavior already tested elsewhere. Keep the
  cheapest one.
- Edge cases no user has hit.
- Private helpers that the public behavior already covers.

When you fix a bug, extend an existing test before adding one. When behavior
changes, delete the old behavior's tests; don't bend them to fit.

How to write them:

- Use the cheapest layer that can see the failure. Default to a Vitest test
  next to the code, with React Testing Library for components. Don't mock React
  hooks. Use a browser journey only for what needs a real browser.
- Never hide a flake with retries, longer timeouts or looser assertions. Find
  whether the product, the fixture or the test is wrong, and fix that.

## Open-source boundary

This repository is public. Never commit values that only make sense inside Block: the employee-only bb-block community and its hosts (`block.builderlab.xyz`, `buzz.block.builderlab.xyz`, `*.communities.block.xyz`), private GitHub organizations or repositories, organization-specific SSH users, internal hosts, cloud accounts, IAM roles or buckets, internal ticket keys, `go/` links, internal Slack channels, or real employees' names and personal setups. Public Builderlab (`app.builderlab.xyz`, `*.communities.builderlab.xyz`) is supported and fine.

Distributor-specific values belong in the relevant release configuration: build-time settings for clients and deployment configuration for the relay. If a setting is missing, add a generic one; never hardcode a Block-only value or special-case a host or organization.

The rule covers functionality, not only identifiers. Every feature here must be generic: useful to any operator or distributor, with no knowledge of one company's internal services, workflows or identity setup. Functionality that only serves Block lives in Block's private repositories (release builds, deployment configuration, private plugins) and reaches this code only through generic settings or documented extension points that never name, detect or special-case a specific organization, plugin or service. Review judges a change's purpose and approach, not just its strings.

Tests, fixtures, docs, and examples use example values (`example.org`, `example-org`, fictional names).

These restrictions also apply to issues, PR text, commit messages and reviews. Keep quotes, attributions and links from internal discussions private except as described below.

**Buzz citations.** As an exception to the rules above, public PR descriptions, GitHub comments and reviews, and checked-in documentation may cite Buzz messages, threads and artifacts using `buzz://` URLs containing only opaque IDs, such as channel UUIDs and event IDs. The citation may carry over when GitHub copies the PR description into a squash commit.

If an artifact URL requires anything beyond opaque IDs, such as a project slug or community host, cite the Buzz message that shared it instead. Keep private content, internal hosts and access tokens out of citations. Show the full URL in inline code because GitHub strips `buzz://` destinations from Markdown links. Explain the relevant context for readers without access.

The team discussed this exception in `buzz://message?channel=dcbc45d2-e9cc-45b3-940b-568dd06652ff&id=4ecc1e7d704937a87f45bc30935ba7a407f2ac16b2a73dc30db06dbf48fdb8a9`.

**Commit identity.** The author and committer fields and the `Co-authored-by` and `Signed-off-by` trailers may carry an internal address, including a Buzz agent's `<pubkey>@<relay host>` on bb-block. See [Commits and PRs](#commits-and-prs).

Reviewers treat a violation as a blocking finding.

## Where Buzz lives

This repository (`block/buzz-app`) holds the Buzz desktop and web app. Buzz's open-source code is split across these repositories:

| Repo | Holds |
|------|-------|
| [block/buzz](https://github.com/block/buzz) | Relay and the web pages it serves (invite links, repositories, admin), NIP specifications, shared Rust crates and the `buzz` CLI |
| [block/buzz-app](https://github.com/block/buzz-app) | Desktop and web app |
| [block/buzz-mobile](https://github.com/block/buzz-mobile) | iOS and Android app |
| [block/buzz-plugins](https://github.com/block/buzz-plugins) | Directory of publicly installable Buzz plugins |

Protocol changes (event kinds, NIPs) start in block/buzz; the apps follow its specs. Every NIP spec lives in block/buzz `docs/nips/`, and its formal models in `docs/formal/nip-<name>/`; never in block/buzz-app or block/buzz-mobile. File issues in the repo that holds the code.

## Commits and PRs

Sign off every commit with `git commit --signoff`. An agent committing as its
human adds a `Co-authored-by` trailer for itself, and an agent committing as
itself credits its human. A Buzz agent's trailer uses its Buzz identity:
`Co-authored-by: <agent name> <<pubkey hex>@<relay host>>`. Other agents use
their tool's usual co-author line.

## Inspect a live agent session

To debug an agent conversation, open its live viewer for the human and leave it
running:

```sh
bin/node scripts/session-debug.mjs '<Buzz thread ID or link>'
```

## Fork guardrails (ytheesh96/buzz-app)

In this fork, the `guardrails` CI job (`.github/guard/guard.mjs`) enforces
these rules, and they override the commit identity guidance above:

- Author and committer are `ytheesh96 <220277619+ytheesh96@users.noreply.github.com>`,
  name included. Only GitHub's own commits (web edits, squash merges) and the
  Actions bot are exempt, and in CI only when GitHub reports them verified.
  No `Co-authored-by` (or other `-by:`) trailer names an npub or `@buzz` address.
- Commit identities, file paths, added lines (binary files included), commit
  messages, the PR title, body and branch name carry no real IPv4 or IPv6
  addresses (only loopback, private, RFC 5737 / RFC 3849 ranges), tailnet
  (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) addresses, `*.ts.net` hostnames,
  Gmail addresses, tokens (GitHub, Anthropic, OpenAI, `tskey-`), Nostr secret
  keys (`nsec1…`, or 64-hex next to a secret/private-key name) or private keys.
  Use example values (`example.org`, `example-host.ts.net`, `203.0.113.7`,
  `2001:db8::1`). A known-fake address or hostname on an added file line can
  carry `guard-allow: <why>` (CI warns about each one; it never covers secrets,
  the denylist, messages or PR text). A private denylist (names, private
  hostnames) comes from the `BUZZ_GUARD_DENYLIST` secret in CI and `~/.config/buzz-guard/denylist` locally;
  it never appears in the repo or the logs. It skips the author and committer
  names of GitHub's web-flow commits (`--web-flow-names`), since squash merges
  carry the account's display name.
- New `obj[key] ?? fallback` or `key in obj` on a plain object with a variable
  key gets a warning: `constructor` and `__proto__` are found on
  `Object.prototype`. Use a `Map`, `Object.hasOwn()` or `Object.create(null)`,
  or add `// proto-safe: <why>` when the key can't be untrusted. Generated
  files, merge commits and moved lines are skipped.
- A PR that deletes or moves most of a file upstream changed in the last 90
  days gets a warning: restructuring upstream-hot files raises sync conflicts.

Commits already in block/buzz-app's main are skipped. Run it locally with
`node .github/guard/guard.mjs --base origin/patched --head HEAD --upstream upstream/main --hot-files`;
`.github/guard/pre-push` explains the optional hook.

Known limits (the checks catch mistakes, not a determined author): a value
split across strings or lines, encoded (base64, hex, escapes) or hidden in an
image is not seen; a dotted number after "RFC", "section", "version" or a
browser token (`Chrome/`), or with all four parts below 10, counts as a version, not
an IP (never one in `100.64.0.0/10`); a file with a NUL byte is binary and
skips the IP and hex-key rules; `guard-allow:` and
`proto-safe:` markers are honour-system (reviewers should read them); annotated
tag messages and PR comments are not scanned; and a leak that reaches GitHub is
public even if CI then fails, so run the pre-push hook. CI runs the base
branch's `guard.mjs`, so a PR can't weaken the check it is judged by, though it
can still edit the workflow file: review changes under `.github/guard/` and
`guardrails.yml` by hand (the job warns about them).

When a review finds a repeatable mistake, add a check for it here: a rule in
`.github/guard/guard.mjs` with a failing sample in `guard.test.mjs`, or a lint
rule, so the same mistake can't land again.
