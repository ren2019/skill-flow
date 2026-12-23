# Audit fork relationships

Run `skill-flow audit <sourceId>` to check the immediate parent of a managed Git subscription.
Add `--json` for the CLI envelope. This command makes read-only network requests. It reads
existing state without initialization and never advances a baseline, edits a subscription,
writes a checkout or plans updates. Normal install, update and Pin behavior is unchanged.

## Explicit relationship and comparisons

Keep a trusted JSON file outside the downloaded repository. The default is
`<state root>/upstreams/<sha256 of UTF-8 source ID, lowercase hex>.json`.
Use a user-owned directory and single-link file (0700/0600 recommended, private ACL on Windows).
No repository configuration is searched. Only an absent default enables discovery.
Override it for one check with
`skill-flow audit sample --config /absolute/path/to/audit.json --json`. The source ID and
locator must match the manifest exactly. Replace all example addresses and hashes with
reviewed values. Omit a baseline when its provenance is unknown.

```json
{
  "sourceId": "sample",
  "locator": "git@private.example:team/tool.git",
  "upstream": {
    "url": "https://github.com/community/tool.git",
    "ref": "main",
    "baseline": "1111111111111111111111111111111111111111"
  },
  "comparisons": [
    {
      "name": "community-parent",
      "url": "https://gitlab.com/group/project.git",
      "ref": "refs/heads/main",
      "baseline": "2222222222222222222222222222222222222222"
    },
    {
      "name": "official",
      "url": "https://github.com/vendor/skills.git",
      "ref": "main",
      "path": "skills/example",
      "baseline": "3333333333333333333333333333333333333333"
    }
  ]
}
```

Use `upstream` for an independently maintained repository. This explicitly selects the
direct upstream and skips discovery. To keep native discovery, omit `upstream`. After
reviewing the discovered parent, supply `parentBaseline` with the same three fields as
`upstream`. Only an exact discovered URL and normalized ref match can use this baseline.
A changed or inaccessible parent cannot silently inherit it. No observed head, installation
commit, list pin or package version supplies a missing baseline.

The optional `platform` key on the source or each individual remote accepts `github`,
`gitlab`, `forgejo` or `git`. GitHub.com and GitLab.com are recognized by host. For
self-hosted services choose the provider explicitly. The instance API is assumed to be at
the HTTPS origin root. SSH ports are never treated as HTTPS ports. Repository metadata uses
[GitHub parent](https://docs.github.com/en/rest/repos/repos#get-a-repository),
[GitLab forked_from_project](https://docs.gitlab.com/api/projects/) or
[Forgejo API v1](https://forgejo.org/docs/latest/user/api/usage/) repository parent.
An explicit negative fork flag means no parent. Missing evidence remains unknown.

## Reading results

Each of up to 16 comparisons has a unique ASCII name, URL, ref and optional repository-relative
directory and baseline commit. Use HTTPS without credentials, git@host:owner/repo.git or
ssh://git@host:port/owner/repo.git. Use a bare branch name, refs/heads/…, refs/tags/…,
HEAD or a full lowercase commit ID. Use simple ASCII path components. URL parameters,
traversal, symlinked config files and unknown fields are rejected.

Git reads advertised refs with ls-remote. Annotated tags use their peeled pointer. The
subscription section reports local lock facts separately from every comparison. A change
reports unequal object IDs only. It conveys no direction, ancestry or compatibility.
For a GitHub directory the command resolves both commits to trees and compares the
[directory object IDs](https://docs.github.com/en/rest/git/trees#get-a-tree).
Repository changes outside that directory leave the result unchanged. Missing directories,
incomplete API results and unavailable permissions yield unknown. Directory and raw SHA
verification currently require the GitHub API. Other providers can report branch and tag
pointers. Metadata requests are anonymous. Git uses the local noninteractive transport.
Review the trusted endpoints and Git settings before running. Both output formats include
repository locations and should be kept private.

Exit 0 means all requested observations completed, including any detected changes.
Exit 3 means the query ran but some evidence is missing. Check data.incomplete, reason and
each point's change and reason. Exit 2 covers invalid configuration, unknown source or
unreadable state. Keep the last reviewed configuration to undo a manual baseline edit.
Removing the config argument restores the local default, or discovery when absent.

JSON ok indicates query execution only. Require exit 0, ok=true and data.incomplete=false.
A complete data.verdict is changed or unchanged for the observed points. With no points,
unchanged makes no claim about unobserved remotes. Exit 3 sets meta.partial and emits
AUDIT_INCOMPLETE. The verdict is partial with any known comparison (including upstream)
or unavailable with none. Preserve known changes and inspect each reason in both cases.
