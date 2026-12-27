# External tools on macOS and Linux

Skill Flow delegates one explicit operation at a time. The external installer owns all files,
including its dependencies and updates. No command below adopts or projects a managed copy.

## Preview first

`skill-flow external install agent-reach --part program --scope global --json`
returns the exact executable, arguments, directory, effect and confirmation digest. Review
these and repeat with `--confirm <digest>` to run that step. Preview the separate
`--part skills` step after checking the program. A missing tool has no digest. A changed
executable, selection or scope requires another preview. A completed command is not
evidence of activation. On failure, check for partial changes with the original owner.

The CLI trusts user-installed tools in ~/.local/bin, the current Node bin directory,
Homebrew and standard system bin directories. It ignores project PATH entries and source
recipes. Check the printed real path before consent. External tools may contact the network
and run their own installation logic. The digest covers local inputs, not future downloads.
For skills add, supply a trusted preinstalled [skills CLI](https://github.com/vercel-labs/skills/blob/main/docs/commands.md#skills-add)
instead of resolving an executable from a project via npx.

| Provider | Program | Separate Skill step | Reference |
| --- | --- | --- | --- |
| agent-reach | uv tool install from the official release ZIP, never PyPI | agent-reach setup also enables default channels | [Official install guide](https://github.com/Panniantong/Agent-Reach/blob/main/docs/install.md) |
| lark | npx @larksuite/cli@latest install | skills add larksuite/cli -y -g, full collection. Check uses lark-shared as a sentinel. | [Lark CLI](https://github.com/larksuite/cli#readme) |
| playwright | npm global @playwright/cli@latest | playwright-cli install --skills with --scope project --project /absolute/path or --scope global (adds --global). Inspect the actual layout for that version. | [Playwright CLI](https://github.com/microsoft/playwright-cli#readme) |
| gws | npm global @googleworkspace/cli | Repeat --skill for gws-drive, gws-gmail or gws-calendar in one global skills add operation | [Workspace CLI](https://github.com/googleworkspace/cli#readme) |

## Check without running tools

Run once per client with the exact search order of that client. Repeat --bin-dir or
--skill-root in priority order. The first candidate is reported separately from aliases
and lower-priority matches. A broken first candidate blocks a positive result.
Use the Skill directory's parent as the root. The example is illustrative.

```sh
skill-flow external check agent-reach --entry editor \
  --bin-dir "$HOME/.local/bin" --bin-dir /usr/local/bin \
  --skill-root "$HOME/.agents/skills" --skill-root "$HOME/.codex/skills" --json
```

This reads files only. Agent Reach version discovery checks adjacent uv distribution
metadata. For other layouts supply a trusted client observation with --evidence FILE.
The following is the JSON shape. Replace example values with independently observed
facts from that client, never promote a lookup candidate to an actual invocation.
Fingerprints are lowercase SHA-256 of executable and SKILL.md bytes. Paths are canonical.
The bundled fingerprint must come from the vendor copy paired with this CLI.
Omit unsupported assertions. The caller is responsible for observation authenticity.

```json
{
  "provider": "agent-reach", "entry": "editor", "observedAt": "2026-01-01T00:00:00Z",
  "executable": "/example/bin/agent-reach", "cliSha256": "<digest>", "cliVersion": "1.6.2",
  "upstream": "up-to-date",
  "skills": {
    "agent-reach": {
      "file": "/example/agent-reach/SKILL.md", "sha256": "<digest>", "invocation": "success",
      "bundledSha256": "<vendor digest>", "requiredCommandsPresent": true
    }
  }
}
```

Use failed for an observed failure and update-available for a known newer release.
Future observations or records older than 24 hours are unverified. A different entry,
changed program or replaced document invalidates dependent evidence. Equal versions alone
cannot establish compatibility. A mismatched vendor digest can reflect customization.
Exit codes are 0 complete, 3 partial, 4 blocked, 2 invalid input and 1 execution error.
Reports include local paths. Redact them before sharing.

Explicit tracking remains optional via `skill-flow adopt <path>`. To stop tracking,
inspect `skill-flow remove <sourceId> --dry-run --json`, verify external ownership, then
confirm removal with --yes. External installations stay in place. To undo installation,
use the original vendor's instructions. Legacy external status/update may run configured
commands and are outside the read-only check.

## Reviewed local packages

Use `skill-flow external package <id> --json` for a local package document. The original
recipes and the separate Ego identity restrictions still apply to their own commands.
This entry delegates one package operation across all listed entries. It never invokes
a discovered component, installs a second bundled CLI or deploys a Skill.

Put the document at `~/.config/skill-flow/packages/<id>.json` with mode 0600. It must be
a regular, unlinked file you own, outside downloaded Skills. Use a simple file ID.
Only create it after independently reviewing the package source, manager executable and
arguments. Replace the sample hash with the SHA-256 of the trusted package manager's
resolved executable. Review a replacement manager before repinning. The pin covers
that local file only. It gives no assurance about downloads or package lifecycle hooks.

A fifth CLI needs only a new document. This example uses synthetic paths and IDs.

```json
{
  "manager": "npm",
  "managerSha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "package": "agent-browser",
  "source": "agent-browser",
  "install": ["install", "-g", "agent-browser"],
  "update": ["update", "-g", "agent-browser"],
  "check": ["ls", "-g", "--depth=0", "--json", "--long"],
  "cli": [{"entry":"codex","name":"agent-browser","roots":["/example/bin"]}],
  "skills": [{"entry":"codex","name":"agent-browser","roots":["/example/skills"],
              "sourceId":"tools","leafId":"tools:agent-browser","private":false}]
}
```

For each CLI or Skill, supply the actual client's ordered search directories.
Use an empty skills array if none are associated. A Skill references an existing
source and valid leaf. The check compares the selected path to the source or its
active projection and document digest. A private adaptation gets its own row with
`private: true`. Missing, unverified or App-contained private entries block writes.
This comparison covers SKILL.md, not the full supporting directory. A missing dynamic
Skill can require first launch. Recheck after onboarding. File discovery alone leaves
actual invocation unverified.

### Review and confirmation

1. Inspect the document and inspection commands returned without running any manager.
2. Repeat with `--review <review>` and `--action check`, `install` or `update`.
   This authorizes manager queries. Inspect the resolved manager, package source,
   arguments, global scope, targets, component status, impact and reason.
3. Only for a ready install or update, repeat the exact preview arguments with
   `--confirm <confirmation>`. The command reconstructs the plan first. Changed
   configuration, manager, registration, files or lookup order require fresh review.
   Check the returned after snapshot even if the external command failed.
4. For an unregistered existing App, normal install and update stop. Only after
   separately reviewing `--action adopt` can the same command with
   `--consent-adopt <adoptionConsent>` attempt `brew install --cask --adopt <package>`.
   Brew decides whether the existing bundle is acceptable. On refusal, inspect
   manually. No replacement, fallback install, force, uninstall or cleanup follows.

Exit 0 covers review, a ready preview or a completed check. Exit 3 indicates partial
evidence or guidance, 4 a blocked plan, 2 invalid options and 1 an unsuccessful
operation or postcheck. Keep output private. It includes local paths and hashes.
A manager can leave partial changes. Reversing the Skill Flow code does not undo them.

### Supported argument vectors

Only the listed argv forms are accepted. There is no shell or executable specified
by a Skill. Here NAME denotes one package, and SOURCE its reviewed origin.

| Manager | install | update | check |
| --- | --- | --- | --- |
| npm | install -g NAME or NAME@latest | update -g NAME or install -g NAME@latest | ls -g --depth=0 --json --long |
| uv | tool install SOURCE | tool upgrade NAME | tool list --show-paths |
| brew | install --cask NAME | upgrade --cask NAME | list --cask --versions |

For npm and Brew the source equals the package name. uv also accepts a GitHub
latest-release ZIP URL. Homebrew adds an outdated query for a registered cask.
For casks add an app object with the absolute path, independently verified
CFBundleIdentifier and relative helper path. For example, a synthetic app object is

```json
{
  "path": "/Applications/Example.app",
  "bundleId": "example.placeholder",
  "launcher": "Contents/Frameworks/ego Framework.framework/Versions/{version}/Helpers/ego-browser"
}
```

The disk version fills the version segment. The bundle identifier and canonical helper
path establish a lookup match only. No helper is run. CLI version remains unknown.
Use `--running-version <version>` for a separately observed process version. A difference
from disk prompts a manual restart. Only the manager's outdated result can authorize an
App update when its receipt and the disk agree. Self-update or receipt drift prompts
manual reconciliation. The workflow never reads browser profiles or spaces.

### Existing uv tools from Git

Use a private document named after the normalized package, for example
`~/.config/skill-flow/packages/demo-kit.json` with mode 0600. This opt-in
workflow supports an existing Unix uv tool with one launcher, one Python
package directory at repository root and a Git branch receipt. It requires
Git, Python 3.11+ with tomllib, uv's default tools directory and a filesystem
supporting atomic directory exchange. Substitute verified local values below.

```json
{
  "manager": "uv",
  "managerSha256": "<64 lowercase hex digits from the actual uv executable>",
  "package": "demo-kit",
  "source": "git+ssh://git@example.org/team/demo.git@stable",
  "git": {"module": "widget", "commit": "<40 lowercase hex digits of the installed commit>"},
  "install": [],
  "update": [],
  "check": ["tool", "list", "--show-paths"],
  "cli": [{"entry":"shell","name":"demo","roots":["/example/.local/bin"]}],
  "skills": []
}
```

Keep all existing Skill rows, including private adaptations and links. Only use
an empty array when there are no associated Skills. List every client to be
protected. The checker reads the selected directories and their registered
origins recursively. Nested links in Skill trees are unsupported.

1. Save the old private document and CLI. Replace any machine-specific update
   template with empty arrays as above. Pin the actual installed commit after
   comparing its package files. For a non-editable local build with an existing
   Git receipt, set `git.localOrigin` to the absolute path in the installed
   direct_url.json file URL. This only identifies the initial installation.
   Updates always fetch the declared source. Supported transports are
   `git+https://`, `git+ssh://git@` and absolute `git+file://`, with an explicit
   `.git@branch`. An SSH source can retain a matching HTTPS receipt on the same
   host and path. No credentials or custom command templates are accepted.
2. Inspect `skill-flow external package demo-kit --json`. Repeat with
   `--review REVIEW --action adopt`. This fetches the branch into temporary
   storage. Compare the source, receipt, expected commit, program and Skill
   fingerprints before repeating with `--consent-adopt ADOPTION_CONSENT`.
   Adoption records the existing environment under
   `~/.local/state/skill-flow/git-packages/demo-kit/`. It leaves the uv
   installation, Skill files, source locks and upstream audit baselines intact.
3. Use the same review with `--action check` or `--action update`. Compare
   `git.expected`, `git.target`, `git.tree`, `git.commits` and `git.changes`.
   Inspect the full diff independently, including build hooks. Changes to
   common build and dependency files, a non-fast-forward, failed fetch or
   local drift block automatic updating. A new commit can have the same
   version. A current installation receives no confirmation token.
4. Repeat only the approved update with `--confirm CONFIRMATION`. The worker
   revalidates the branch and local state under a package lock. It uses
   offline uv with an exact commit from a private bare repository, copies
   dependencies and the original receipt, verifies the staged module and
   launcher, then exchanges environments. Build hooks run as the user.
   Offline uv is not a sandbox. A cold build cache can block the operation.
   Recheck the result with `--action check`. Verify the tool separately.
   The bridge displays the configured Git source and directs changes to the
   CLI. Fixed recipes stop on a same-name document or retained adoption.

#### Recovery

Stop concurrent maintenance. Preserve the transaction directory and the
package state. A failed build leaves the active installation in place.
After a failed postcheck the worker attempts an exchange back and verifies
the original fingerprint. A consumed approval cannot be reused. On
`rolled-back`, the previous directory now contains the failed candidate.
On `recovery-required` or interruption, compare both trees, the receipt and
direct_url.json with `plan.json` before taking any action.

For manual rollback after success, verify that the live environment still
matches installed.json and the returned backup matches `plan.installed`.
Exchange these two directories atomically on the same volume, verify the old
environment and restore only `plan.installed` as installed.json with mode
0600. Keep the generation file and Git mirrors. Repeat the check. To withdraw
adoption, archive the package-specific state and restore the prior document
and CLI together after verifying the prior installation. Avoid deleting
Skills or restoring unrelated state. The lock only coordinates this updater.
Power loss, concurrent external writes and unsupported tool layouts require
manual reconciliation.

Run `python3 scripts/testing/git-package.py` after `npm run build` for an
isolated local-repository exercise with real uv and an injected postcheck
failure. It uses no registry dependencies.

## Skill dependencies

Use `skill-flow dependencies list --json` (alias `deps`) to find valid leaf IDs, existing
package document IDs and instance paths. In the Mac app open a Skill and select **依赖**.
Associations live in the local state root's `skill-dependencies.json` under the same
mutation lock as source deletion. Nothing is written into the Skill. The first link
becomes the maintenance owner. Roles are per Skill and multiple primaries are allowed.

```sh
skill-flow deps add --skill team:writer --npm @example/tool --bin tool --prefix "$HOME/tools" --root "$HOME/tools/bin" --json
# Review the manager path, hash, lookup, package version and prefix before registration.
skill-flow deps add --skill team:writer --npm @example/tool --bin tool --prefix "$HOME/tools" --root "$HOME/tools/bin" --confirm DIGEST
skill-flow deps link --skill team:reader --program DOCUMENT --role primary
skill-flow deps link --skill team:reader --target team:writer
skill-flow deps usages --program DOCUMENT
skill-flow deps check --skill team:reader
skill-flow deps update --skill team:writer --program DOCUMENT
skill-flow deps update --skill team:writer --program DOCUMENT --confirm DIGEST
skill-flow deps transfer --skill team:writer --program DOCUMENT --target team:reader
skill-flow deps unlink --skill team:writer --program DOCUMENT
skill-flow deps unlink --skill team:reader --target team:writer
```

Each command accepts `--json`. Use `--program /absolute/executable` for an unmanaged
file. For a previously reviewed package use its document ID. The first link previews
the configuration and requires repeating with `--confirm` to allow future inspections.
Subsequent links reuse that reference. Only link trusted records. Inspections can
invoke pinned managers, query registries and fetch a Git branch. A changed document
blocks checks until its references are removed and reviewed again. Unlinking never
uninstalls or deletes package documents. Relink an existing document after the last
unlink. Transfer shared ownership and remove incoming and outgoing links before deletion.

For npm, provide ordered absolute client directories with repeated `--root` or use
the process PATH. The default lookup follows the current PATH at each check and
confirmation. Explicit roots keep their original order. Only canonical Unix global layouts with unambiguous launchers
are supported. Windows shim execution is unavailable. Stable x.y.z releases can
be compared automatically. An upgrade can run package hooks and may leave partial
changes. Check the report for disk and launcher verification. No program invocation
is inferred from registration. CLI and desktop update checks include linked programs
once per instance. Skill updates never apply program upgrades. A program approval
covers one plan, including the owner and all affected users.

After building, run `python3 scripts/testing/npm-dependency.py` for a real npm
upgrade with a temporary prefix and a synthetic package from a loopback registry.
Only this test deliberately launches the fixture executable.
