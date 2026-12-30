# Nipcat macOS scheduler

Orca and T3 Code pin this Action to the same commit. After changing it, run
`node --test .github/actions/nipcat-mac-scheduler/*.test.mjs`, commit the
Action first, then update both references in each project's
`.github/workflows/nipcat-macos-backfill.yml`. Pin the reviewed SHA because
the scheduler receives private dispatch credentials.

The caller verifies the tag and commit and checks out its own release scripts.
The Action passes the tag and commit to a fixed private workflow for each project.
Run titles must end with the public run ID and attempt, such as `#123.1`.
Only the private build job counts as a Mac accepting the work.

- An unclaimed request gets three minutes. An active build gets 35 minutes
  from dispatch. If private status is inaccessible, check public assets for
  up to 15 minutes. Forced cloud builds and retries skip dispatch.
- Only verified assets suppress the cloud job. A late private runner or a
  hosted fallback rechecks the release before packaging. Keep the project
  publishers' checks for concurrent uploads.
- Reconcile a lost, unassigned hosted queue slot at most twice. This uses
  the caller's Actions write permission and never starts a second private request.
- Give the builder token Contents write for dispatch and Actions read for
  status on the private repository. No runner administration or cross-repository
  cancellation permission is needed. The project checker receives the public
  token but no private builder credentials.
