# Codex Skill invocation policy

The command operates on one active global Codex copy using its Skill leaf ID.
It never converts a symlink, claims an external installation or changes a source checkout.
Use a dedicated test environment. Inspect the source and projection before applying.

1. Run `skill-flow policy <leafId> --harness codex --json` to inspect the upstream value
   and digest, stored intent, deployed field, unexpected drift and any blocking conflict.
   The upstream file remains in the source checkout. Null means the field is absent.
2. Add --mode manual to require explicit invocation, --mode auto to allow implicit
   selection, or --mode follow to remove the override and inherit the current upstream value.
   The default changes only policy.allow_implicit_invocation in agents/openai.yaml.
   With manual or auto, optionally set --display-name, --short-description or
   --default-prompt. Values are single-line strings up to 512 characters. They affect
   only interface fields in YAML. The Skill description and scripts stay untouched.
   Add --clear-ui to a mode to restore the current upstream UI fields. Follow clears
   all overrides. Local output and the replay array can contain private prompt text.
3. Review target, desired value, conflict, replay arguments and confirmation. Pass the
   digest via --confirm to the same command. The replay array can be used as individual
   arguments for explicit reapplication. Each changed plan needs fresh review. A null digest on a
   conflict-free mode preview means no write is needed. Script consumers must check
   the exit code, not only the presence of a digest.
4. Inspect again after applying. written includes intent-only changes, while fileWritten
   describes the deployed file. Intent lives under the Skill Flow state root in
   codex-policies, keyed by leaf ID and bound to the canonical Codex target. A
   separate sync outside the managed update workflow can replace the deployed copy.

Use --client-support unsupported to block an incompatible client. Client support defaults
to unknown. Only supply supported when the client capability is known independently.
Other known harnesses are outside this editor's support. Unknown harnesses stay unknown.

## Reviewed managed updates

Run `skill-flow update <sourceId> --dry-run --json`. Inspect the ordinary update
report and data.check.codexReplay.items. The CLI also returns a confirmation digest.
Pass it to `skill-flow update <sourceId> --confirm-policies <digest> --json` to
approve replay during the update. The normal decision and backup checks for unrelated
changes remain active. Missing, stale or unsafe plans stop with a diagnostic. Clients
that cannot submit the digest must use this CLI for groups with saved policies.

The plan checks the incoming checkout before the preview releases it. It excludes only
the exact expected override from local-change decisions. A changed source, unreviewed
target edit, unavailable leaf, or conflicting controlled field requires a fresh review.
The updater renders a disposable copy before journal preparation, checks its fingerprint
after deployment and preserves the vendor checkout. A per-group failure uses existing
recovery. Commands such as check-updates are not confirmation previews.

## Verification by the owner

Use an isolated honcho-recall fixture with a harmless synthetic request. Never query private
memories for this test. Record the client version, target, time and selected path independently.

- Start a fresh session and explicitly select $honcho-recall. Check the loaded path and
  invocation outcome separately. Repeat with a nonexistent name as a negative control.
- In separate fresh sessions, try an unnamed matching request and an unrelated request.
  With manual mode the matching request must not implicitly invoke this Skill.
  With auto mode invocation is allowed, not guaranteed. A single absence proves nothing.
- Compare evidence after switching back to follow. Never treat a successful file write
  as recognition or invocation. Both remain unverified in this CLI.

## Boundaries and recovery

Ambiguous YAML, duplicate fields, redirected paths and competing field edits stop writes.
Ordinary unrelated YAML fields survive and are reported separately. Unrelated upstream
metadata should be refreshed in the copy through the normal reviewed update before replay.
For a pstack workflow, changes to Markdown, scripts, roles or other assets require separate
review. No automatic fork, description rewrite or script modification is offered.

Preview follow and confirm to undo one intent against the current upstream field.
If the controlled value was independently edited, preserve the files and resolve the
conflict before retrying. Intent persistence failure attempts to restore the previous
YAML. This pair of writes does not guarantee power-loss recovery. If interrupted, inspect
both records before another application.
