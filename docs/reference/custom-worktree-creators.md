# Custom worktree creators (protocol v1)

Phase 2A adds a host-native creation strategy boundary. Existing Git checkout and sparse checkout still use their existing add functions, base refresh options and setup ordering. Custom creation is verified before Orca registers metadata, creates shared links, runs setup or launches an agent.

## Configuration and approval

Local `Repo.worktreeCreator` settings are accepted by `repo.update`, the repository IPC update API and persistence:

```json
{
  "mode": "custom",
  "custom": {
    "command": ["C:/tools/creator.exe", "{requestFile}"],
    "timeoutMs": 1800000,
    "idleTimeoutMs": 120000,
    "supportsDryRun": true,
    "materializationMode": "checkout-base",
    "description": "Local workspace creator"
  }
}
```

`mode: default` explicitly selects the existing Git implementation and ignores a YAML creator. `mode: custom` with a local `custom` command takes precedence over YAML. `auto` prefers a local custom command; otherwise `auto`, or an absent local configuration, considers the YAML declaration before host strategy selection. `windows-refs-cow` selects the native Windows strategy described below.

```yaml
worktree:
  creator:
    command: [node, tools/create-worktree.cjs, '{requestFile}']
    supportsDryRun: true
    materializationMode: checkout-base
```

The first attempt to use YAML returns `creator_approval_required`, including the normalized argv preview and SHA-256 fingerprint. After reviewing the command and its implementation, a user can set local settings to `{mode: "auto", approvedYamlCreatorFingerprint: "<fingerprint>"}` through the repository update API. Changed configuration requires a fresh approval. There is no new approval dialog in this phase. The fingerprint covers normalized configuration, including environment values; it does **not** hash executable/script contents. Approval authorizes native code execution with the runtime user's privileges, not a sandbox.

Commands must be argv arrays, with 1–128 nonempty strings and at most 8192 characters per argument. Unknown custom fields, invalid option types, NULs and invalid environment keys are rejected. Environment overrides cannot use the `ORCA_` namespace. Both timeout values are positive integer milliseconds, capped at two hours; defaults are thirty minutes total and two minutes without a valid progress event. Sparse custom creation is rejected explicitly.

## Request and stdout protocol

One process handles an entire creation. Orca invokes argv with `shell: false`, hides the Windows process window and sets cwd to the source root. `{requestFile}` is substituted in each argument. The same UTF-8 JSON is written to stdin and to the file named by `ORCA_WORKTREE_CREATOR_REQUEST_FILE`:

```json
{
  "protocolVersion": 1,
  "operationId": "<uuid>",
  "dryRun": false,
  "sourcePath": "<canonical source>",
  "targetPath": "<Orca-planned target>",
  "branch": "<Orca-planned branch>",
  "baseRef": "main",
  "baseOid": "<resolved commit>",
  "reuseExistingBranch": false,
  "materializationMode": "checkout-base"
}
```

Environment variables also expose `ORCA_ROOT_PATH`, `ORCA_WORKTREE_PATH`, `ORCA_WORKTREE_BRANCH`, `ORCA_WORKTREE_BASE_REF`, `ORCA_WORKTREE_BASE_OID`, `ORCA_WORKTREE_OPERATION_ID` and `ORCA_WORKTREE_DRY_RUN` (`1` or `0`). Scripts must read argv as data and must not re-interpret it through a shell.

Stdout is strict newline-delimited JSON. Diagnostics belong on stderr. Unknown events, invalid JSON, duplicate/missing results, wrong result versions and oversized output are rejected. Unfinished stdout lines and accumulated stderr are each bounded to one MiB.

```json
{"type":"progress","stage":"materializing","message":"Cloning tracked files","files":1200,"bytes":987654}
{"type":"result","protocolVersion":1,"repositories":[{"relativePath":"","sourcePath":"<source>","targetPath":"<target>","branch":"<branch>","branchCreated":true,"gitDir":"<target gitdir>","commonDir":"<common gitdir>","headOid":"<commit>"}]}
```

`error` events carry a `message` and terminate the operation. Valid `progress` events reset the idle watchdog; delivery is throttled to 100 ms. Total timeout still applies to an endless progress stream. Cancellation and deadlines kill the Windows process tree or the POSIX process group. If exit cannot be confirmed after cleanup, the error explicitly requests residual inspection.

The result must include the root (`relativePath: ""`) and every initialized nested source submodule, up to 256 repositories. All use the planned branch. Orca independently reads actual Git state; returned gitdirs, OIDs and branch ownership never authorize deletion by themselves. Checkout mode requires root HEAD at `baseOid` and each nested HEAD at the parent commit's gitlink. Snapshot mode requires each target HEAD at its corresponding source HEAD. The external creator implements file materialization; this phase does not claim to prove byte-for-byte working-file snapshot fidelity.

## Safety and lifecycle

The source and target roots must be disjoint canonical paths. Nested source gitlinks must be initialized and must not traverse links. The coordinator acquires sorted canonical git-common-dir mutexes for all known repositories and checks source index locks before creation. These mutexes serialize operations within the owning runtime process; they do not exclude unrelated Git clients or another runtime process. Source HEAD/index hashes are checked again after execution.

Verification requires actual linked worktrees with distinct index paths/inodes, matching common dirs, gitdir registration backlinks, planned branches and expected commits. The source HEAD and index SHA-256 must remain identical. Custom creation never invokes the existing local-base-reset callback.

`orca worktree create --name <name> --repo <selector> --dry-run` returns a plan without registering metadata, launching terminals or running hooks. A custom creator must opt in with `supportsDryRun`. Dry-run also verifies unchanged source refs, worktree registrations and common config, unchanged HEAD/index and absent target. It validates the returned repository identities. It does not reserve the selected name/branch or fetch remote bases; a later actual request may choose a suffix or resolve a newer base.

Manifests live in `<Orca data>/worktree-manifests/<operationId>.json`, with private file modes, bounded reads and an fsynced temporary file followed by atomic rename. Tests inject a temporary manifest directory. `WorktreeMeta` stores only strategy, operation ID, manifest ID and materialization mode. No file-level lists enter `orca-data.json`.

On creator failure, the failed journal, planned source repositories and target location remain available for inspection. Orca reports the operation/manifest IDs and residual paths. It intentionally does not recursively delete unverified output or restore a source index that an external process changed. A failed/unverified journal cannot authorize normal removal. Inspect each listed common-dir registration and target before manual recovery; never run global prune or remove an unproven source path.

Verified manifests enable symmetric removal. All rows are preflighted before deletion: source/target containment and identity, index locks, worktree locks, branch identity, dirty state and unexpected nested repositories. Even force cannot bypass identity or lock checks. Removal walks deepest children first, main last, journals completed removals and can resume after recorded child deletion. Created branches are deleted only if unreferenced and still at their recorded commit, using compare-and-swap ref deletion; changed or explicitly preserved branches remain. A crash between Git removal and journal update fails closed and needs residual inspection. Manifest deletion follows successful outer removal. No global prune is used. Legacy worktrees without manifests retain the old removal path.

Shared-link/archive hooks retain their existing integration order. Manifest preflight is conservative: non-force deletion may reject untracked shared links until they are removed or force is explicitly chosen. No archive hook or old orphan-directory fallback may bypass the initial manifest safety gate.

## Hosts, progress and transport

Native runtimes run creators on their own host, including a native runtime reached with `--on`. SSH Git-provider and WSL proxy paths retain default Git creation; custom declarations fail with an approval/host-unsupported error rather than executing on the wrong host. Folder workspaces retain their existing flow. This phase does not add a remote helper protocol.

Desktop IPC progress extends the existing `createWorktree:progress` payload with optional strategy progress while retaining its legacy phase. Runtime clients can subscribe to `worktreeCreationProgress`. Existing renderer consumers safely ignore this new runtime event. Ordinary RPCs keep the sixty-second default; `worktree.create` and `orchestration.workerStart` with new-child/new-top-level receive the maximum creator deadline plus readiness/grace. A dropped transport does not itself cancel server creation; no new durable asynchronous job API is introduced.

## Native Windows ReFS CoW

Set local `Repo.worktreeCreator.mode` to `windows-refs-cow` for strict CoW or `auto` for host-aware selection. Explicit CoW requires a native Windows runtime and same-volume ReFS block-cloning support; unsupported hosts return `creator_host_unsupported`, and cross-volume/non-ReFS destinations return `creator_refs_unsupported`. No full-copy or checkout fallback occurs. `auto` prefers a local custom command or approved YAML creator; otherwise native Windows probes the volumes. A ReFS source on an incompatible/different target volume fails explicitly. A non-ReFS source retains ordinary Git checkout. SSH/WSL proxies cannot execute explicit ReFS mode; a paired native runtime executes on its own host.

CoW uses **tracked-only, checkout-base**. Root source HEAD must equal the planned base OID, and initialized recursive submodule HEADs must equal their parent gitlinks. Every source must have a clean tracked index/worktree. Untracked and ignored files, including generated output without a root ignore rule, are omitted. Full index versions 2–4 are supported; split indexes, sparse/skip-worktree/assume-unchanged entries, symlinks, reparse ancestors, sparse checkout requests and snapshot-source are rejected. LFS materialized contents are cloned as present in a clean source; no fetch, checkout, smudge or hook is run. A clean pointer-only source remains pointer-only.

The runtime probes volume GUIDs, registers each repository with `worktree add --no-checkout`, journals each completed registration, and sends one NDJSON file list to one helper process. The helper uses extended Win32 paths and pins non-reparse ancestors against rename/delete. It exclusively creates each target, clones cluster-aligned prefixes in chunks at most 1 GiB, copies only the final partial cluster, preserves timestamps/sparse/read-only attributes, checks source size/write time, and verifies distinct file IDs plus shared physical extents on up to three largest files. Sparse holes cannot satisfy physical-sharing coverage and fail conservatively rather than silently copying.

After source HEAD/index and file-stat rechecks, source indexes are copied into separate target index files, SHA-256 checked, and passed through independent linked-worktree verification. The index bytes and stat cache are retained, but Git may still refresh stat entries because file IDs or creation metadata differ; this is not a promise that first status never rehashes files. The source is never reset or refreshed. Source writers must remain quiescent throughout creation: handle sharing excludes writes during each clone, and before/after stat checks detect ordinary concurrent changes, but this is not a filesystem snapshot or protection against a hostile writer restoring metadata.

Dry-run probes and validates every repository and reports tracked file counts/logical bytes without target, Git registration, index or manifest writes. Small protocol request files use an isolated OS temporary directory and are removed. Failures retain a failed journal and precise residual paths. Only recorded registrations with proven identities and clean status are eligible for automatic rollback; partial materialization, dirty state, locks, source changes or uncertain identities stop cleanup for inspection. No global prune or blind recursive target deletion is used. Verified workspaces use the existing deepest-first symmetric removal planner.

Build only the standalone helper with:

```powershell
node config/scripts/build-windows-refs-cow-helper.mjs
```

The compiler is the system .NET Framework v4 `csc.exe`, with `/warnaserror+`, Win32 P/Invoke and the framework JSON serializer; no external packages are required. Windows native builds and Windows packaging include `bin/orca-refs-cow-helper.exe`. macOS/Linux native builds are unchanged, and `.build/` binaries remain ignored.

Real-volume tests are opt-in:

```powershell
$env:ORCA_TEST_REFS_ROOT = 'Z:\OrcaCowDemo'
pnpm exec vitest run --config config/vitest.config.ts src/main/worktree-creation/refs-cow.integration.test.ts
```

Tests create only isolated temporary children under this root and remove them afterward. They cover real volume GUIDs/clusters, cross-volume refusal, nested repositories, long/Unicode/read-only/empty files, omitted generated files, shared extents, write isolation and symmetric cleanup. Ordinary CI skips the real-volume cases unless explicitly enabled.
