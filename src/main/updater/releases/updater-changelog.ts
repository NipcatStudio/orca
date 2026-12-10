import type { ChangelogData } from '../../../shared/updater/update-status-types'

// Nipcat builds disable external orca.dev changelog fetches; release notes open directly on NipcatStudio GitHub Releases.
export async function fetchChangelog(
  _incomingVersion: string,
  _localVersion: string
): Promise<ChangelogData | null> {
  return null
}
