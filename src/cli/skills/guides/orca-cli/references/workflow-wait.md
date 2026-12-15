# Waiting on a GitHub Actions workflow run

Use `github.workflow_finished` to wait non-blockingly on a single GitHub Actions run instead of polling or sleeping in the session.

## Preconditions

1. Run `ORCA automations trigger-options --bot '<your name>'` first and verify `github.workflow_finished` appears as an available trigger (not under "none of these start").
2. Otherwise stop without promising a completion watch:
   - If `ORCA bot connectors` shows no GitHub connector, run `ORCA bot connectors --offer github` and create a deadline-only reminder (`--once --by <expected finish plus margin> [--item <n>]`).
   - If GitHub is connected but `trigger-options` lacks `github.workflow_finished`, create only that deadline reminder (`--once --by <expected finish plus margin> [--item <n>]`).
3. Choose the filter before saving:
   - Omit `contains=` to match any completed conclusion.
   - Use `contains="[conclusion=failure]"` (or another exact `[conclusion=<value>]` reserved token) to match only that conclusion case-insensitively.

## Dispatch and exact run link

1. Dispatch with an explicit GitHub repository:

```bash
gh workflow run <workflow> -R github.com/<owner/repo> --ref <ref>
```

2. Use the exact run link (`https://github.com/<owner>/<repo>/actions/runs/<id>`) when returned.
3. If dispatch succeeds without returning a link, report that no wait was created and ask for the exact link. Recover it only from a unique input already supplied in that dispatch and shown in its `run-name`, using `gh run list -R github.com/<owner/repo>` with a complete search of the dispatch window. Zero, multiple, or incomplete matches mean no wait; never pick the latest run or dispatch again to obtain a link.

## Save the wait with immutable repository identity

1. Resolve the immutable repository ID from the exact run link's repository (never infer from your home folder or another checkout):

```bash
gh api --hostname github.com repos/<owner>/<repo> --jq '{id,full_name}'
```

2. Build the complete `--on` rule first (`github.workflow_finished run=<link>` with no `contains=`, or with the chosen `contains=`), then save the one-shot wait (pass `--item <n>` when waiting for an item):

```bash
ORCA automations create --bot '<your name>' --name 'Run <id>' --once --by <expected finish plus margin> [--item <n>] --on '<chosen complete rule>' --prompt '<run ID, immutable repo ID, exact complete --on rule, and deadline instructions>'
```

3. Keep the returned wait ID and verify its saved repository ref names that same repository ID; if identity cannot be verified, keep the wait and report the uncertainty. If saving fails, report that no wait was created and never claim to be watching.

## Post-save check and deadline handling

1. Run one post-save check via the immutable repository ID so repository renames or transfers stay safe:

```bash
gh api --hostname github.com repositories/<repo-id> --jq .full_name
gh run view <id> -R github.com/<name returned for that repo ID> --json status,conclusion
```

2. Only if `status` is `completed` and the saved filter is proven to match, report completion and remove the saved wait with `ORCA automations remove <wait-id>`:
   - Without `contains=`, every completed conclusion matches.
   - An exact `[conclusion=<value>]` filter matches that conclusion case-insensitively.
   - A nonmatching conclusion (such as `success` on a failure-only wait), an incomplete run, a lookup/read error, missing/unknown conclusion, or any other `contains=` text keeps the wait and its deadline so a later matching rerun can still fire.
3. Preserve the run ID, immutable repository ID, and exact `--on` rule (including whether `contains=` is absent or literal) in the saved prompt. When woken by a matching event, report it; if woken by the deadline, run the same repo-scoped check and filter and report that the deadline expired without a confirmed matching completion on any nonmatch or uncertainty. A deadline wake alone never proves the filter matched.
