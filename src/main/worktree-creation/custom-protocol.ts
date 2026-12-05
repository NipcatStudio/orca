import type { CreationReceipt, RepositoryCreationRecord } from './types'

export function parseCreatorResult(value: Record<string, unknown>): CreationReceipt {
  if (
    value.protocolVersion !== 1 ||
    !Array.isArray(value.repositories) ||
    value.repositories.length === 0 ||
    value.repositories.length > 256
  ) {
    throw new Error('Invalid creator result protocol or repositories')
  }
  const repositories = value.repositories.map((entry: unknown): RepositoryCreationRecord => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid creator repository record')
    }
    const row: Record<string, unknown> = Object.fromEntries(Object.entries(entry))
    function field(key: string): string {
      const value = row[key]
      if (typeof value !== 'string' || value.length > 32768 || value.includes('\0')) {
        throw new Error(`Invalid creator repository ${key}`)
      }
      return value
    }
    if (typeof row.branchCreated !== 'boolean') {
      throw new Error('Invalid creator branchCreated')
    }
    return {
      relativePath: field('relativePath'),
      sourcePath: field('sourcePath'),
      targetPath: field('targetPath'),
      branch: field('branch'),
      gitDir: field('gitDir'),
      commonDir: field('commonDir'),
      headOid: field('headOid'),
      branchCreated: row.branchCreated
    }
  })
  if (new Set(repositories.map((row) => row.relativePath)).size !== repositories.length) {
    throw new Error('Duplicate creator repositories')
  }
  return { protocolVersion: 1, repositories }
}
