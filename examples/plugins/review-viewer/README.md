# App Viewer (`review-viewer`)

Build-less Format 2 `trusted-worker` plugin for inspecting project builds, 4-state commit inclusion (`included`, `superseded`, `not_included`, `unknown`), optional `web_play_url` / `webPlayUrl` (`http://`/`https://` only) browser previews, and `.delivery/project.json` review stages across local CLI adapters and Bearer-token HTTP providers.

## Enable & Test

```sh
orca plugin dev load examples/plugins/review-viewer --approve
orca plugin check examples/plugins/review-viewer
```
