# Ego Lite component maintenance

`skill-flow external ego --agent codex --app "/Applications/ego lite.app" --json`
inspects the App candidate, resolves ego-browser in PATH order and checks
the chosen Agent's Skill. Repeat --bin-dir with absolute directories to describe a different
client's PATH. No browser, profile, remote device or invocation probe is involved.
This build has no independently verified vendor fingerprints. Checks still report paths,
conflicts and missing files. App identity, App version, launcher ownership and CLI version
remain unverified. Maintenance actions are disabled and return no confirmation code.
No CLI flag, local package or bundle name can establish trust.

## Requirements for maintenance

The following operations require a reviewed release in the build. The App plist and main
executable must match their release fingerprints. The CLI requires its own matching
fingerprint and the expected location for bundled launchers. A bundled CLI version
remains unknown even when the App version is known. A verified standalone launcher
can report its own declared package version.

Each action previews first. Review before repeating with --confirm and the returned digest.
No digest means guidance or no change. Inspect after for the second snapshot.
A command exit alone cannot verify an upgrade. A version change does not establish compatibility.

- --action upgrade-app gives the [official upgrade guide](https://github.com/citrolabs/ego-lite/blob/main/skills/ego-browser/references/install.md).
  Recheck after onboarding or upgrade. Vendor updates may also affect Skills.
- --action upgrade-cli delegates only the fixed ego-browser upgrade command to the trusted
  selected launcher. A launcher inside the App follows App guidance. Resolve PATH collisions
  first. An external upgrade may have partial effects on failure, so inspect before retrying.
- --action repair-path --bundled-cli "/path/to/bundle/Contents/MacOS/ego-browser" can add a
  missing ~/.local/bin/ego-browser link if that directory has priority. Existing files are
  never replaced. For shell ordering follow the [macOS guide](https://github.com/citrolabs/ego-lite/blob/main/skills/ego-browser/references/install-macos.md).
  Undo by removing only the link after confirming its current destination.
- --action distribute --source /reviewed/ego-browser --agent claude-code links a reviewed
  local Skill into the selected Agent root. Codex is the default. ego-browser-use is also
  accepted as a separate name. Check the entire source first, including scripts. Version and
  digest refer to SKILL.md. For a new reviewed source use --action update-skill --previous
  /old/ego-browser --source /new/ego-browser. Reverse these arguments to roll back.
  An existing independent directory or App-owned link stays protected. No installer is copied,
  and an existing matching Skill gets no second link. To undo first distribution unlink only
  the exact link you created. Source downloads, App changes and shell startup edits are manual.

## Public macOS releases

Add --latest to opt into one read of the [official changelog](https://lite.ego.app/changelog).
The CLI compares the local four-part App version with the highest unlabelled macOS release.
It skips staged rollout and prerelease headings and ignores Windows and GitHub Skill tags.
This is a public-release comparison. It cannot determine an individual device's rollout
eligibility. Missing metadata, unexpected markup or request failure yields unverified.
No remote content selects an executable or affects confirmation. Without --latest,
inspection stays offline. For an applied action the comparison uses the post-action version.
