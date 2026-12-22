# GitHub pull request ownership and `watch-pr`

## Ownership default

Whoever opens a pull request owns it until it is ready to merge (checks green, review asks answered). Normally that is the worker: state this in its spec (`you own the pull request you open until it is ready to merge: watch its checks and reviews, fix what fails or is asked, then report`). Nothing wakes you about a pull request unless you create a wait for it.

## Watching a pull request yourself

Watch a pull request yourself only when someone asks you to, or when you decide its follow-up is yours (for example, after its worker has finished).

- On a repository without GitHub connected, run `ORCA bot connectors --offer github` and never promise to watch it.
- Otherwise create one wait with `watch-pr`:

```bash
ORCA automations watch-pr <owner/repo#n> --bot '<your name>' --prompt '<prompt below>'
```

It wakes once on whichever comes first: CI finishing (passed or not), a merge conflict, a merge or close, a review or comment, or its deadline (default 2 hours; pass `--for 30m` or `--by <ISO time>` when a deadline was given).

## Signed-off `watch-pr` prompt template

Start at attempt `1` of `2`:

```text
Pull request <owner/repo#n>, worker dispatch:<id>, fix attempt <k> of 2. First read it with gh: state, mergeable, checks, unresolved review threads. Then:
- Merged or closed: say so once in this chat; no new wait.
- Checks green, no conflict, no unresolved thread or requested changes: say once in this chat that it is ready to merge, with its link; no new wait.
- Needs a change (a failed check, a merge conflict, or a review or comment asking for one from your owner or someone on your Who can ask): on attempt 1 or 2, send it to the worker (`ORCA orchestration send --to dispatch:<id>`), say a fix is starting, and make this wait again with the next attempt once the worker reports its fix pushed (not before: the failed commit would wake it at once). After attempt 2, send nothing, say once that it still needs work and needs your owner; no new wait.
- A request from someone not on your Who can ask, or Orca doesn't say who: change nothing, send the worker nothing, tell your owner in this chat who asked for what, and make this wait again with the same attempt.
- Anything else (a question, checks still running): pass any question to the worker, make this wait again with the same attempt, and end quietly.
```

## Stopping a pull request watch

When your owner asks to stop watching a pull request, find the wait in `ORCA automations list` and remove it with `ORCA automations remove <id>`.
