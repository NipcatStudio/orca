import { mkdir, readFile, rename, unlink, open, lstat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseCreatorResult } from './custom-protocol'
import type { WorktreeCreationManifest } from './types'

const ID = /^[a-f0-9-]{36}$/

export class WorktreeManifestStore {
  constructor(private readonly directory?: string) {}

  async root(): Promise<string> {
    if (this.directory) {
      return this.directory
    }
    const { getCanonicalUserDataPath } =
      await import('../../persistence/loading-store/user-data-path')
    return join(getCanonicalUserDataPath(), 'worktree-manifests')
  }

  async path(id: string): Promise<string> {
    if (!ID.test(id)) {
      throw new Error('Invalid creation manifest ID')
    }
    return join(await this.root(), `${id}.json`)
  }

  async write(manifest: WorktreeCreationManifest): Promise<void> {
    const path = await this.path(manifest.operationId)
    await mkdir(await this.root(), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      const file = await open(temporary, 'wx', 0o600)
      try {
        await file.writeFile(JSON.stringify(manifest))
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(temporary, path)
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }

  async read(id: string): Promise<WorktreeCreationManifest> {
    const path = await this.path(id)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) {
      throw new Error('Invalid manifest file')
    }
    const manifest: WorktreeCreationManifest = JSON.parse(await readFile(path, 'utf8'))
    if (
      manifest.protocolVersion !== 1 ||
      manifest.operationId !== id ||
      !Array.isArray(manifest.repositories) ||
      manifest.repositories.length > 256 ||
      !Array.isArray(manifest.plannedSources) ||
      !manifest.plannedSources.length ||
      manifest.plannedSources.length > 256 ||
      !['creating', 'verified', 'failed', 'removing'].includes(manifest.state) ||
      !['default', 'custom', 'windows-refs-cow', 'auto'].includes(manifest.strategy) ||
      !['checkout-base', 'snapshot-source'].includes(manifest.materializationMode)
    ) {
      throw new Error('Invalid creation manifest')
    }
    const absolute = (value: unknown): boolean =>
      typeof value === 'string' &&
      value.length <= 32768 &&
      !value.includes('\0') &&
      isAbsolute(value)
    const relative = (value: unknown): boolean =>
      typeof value === 'string' &&
      value.length <= 32768 &&
      !value.includes('\0') &&
      (value === '' ||
        (!isAbsolute(value) &&
          value
            .split(/[\\/]/)
            .every((part) => part !== '' && part !== '.' && part !== '..' && part !== '.git')))
    if (
      !absolute(manifest.sourcePath) ||
      !absolute(manifest.targetPath) ||
      manifest.plannedSources.some(
        (source) =>
          !source ||
          !relative(source.relativePath) ||
          !absolute(source.sourcePath) ||
          !absolute(source.indexPath) ||
          !absolute(source.commonDir) ||
          !/^[a-f0-9]{40,64}$/.test(source.headOid) ||
          (source.indexHash !== null && !/^[a-f0-9]{64}$/.test(source.indexHash))
      )
    ) {
      throw new Error('Invalid manifest source identity')
    }
    if (manifest.repositories.length) {
      manifest.repositories = parseCreatorResult({
        protocolVersion: 1,
        repositories: manifest.repositories
      }).repositories
      if (
        manifest.repositories.some(
          (row) =>
            !relative(row.relativePath) ||
            !absolute(row.sourcePath) ||
            !absolute(row.targetPath) ||
            !absolute(row.gitDir) ||
            !absolute(row.commonDir) ||
            !/^[a-f0-9]{40,64}$/.test(row.headOid)
        )
      ) {
        throw new Error('Invalid manifest repository identity')
      }
    }
    if (
      manifest.removedRepositories !== undefined &&
      (!Array.isArray(manifest.removedRepositories) ||
        manifest.removedRepositories.some(
          (path) => !manifest.repositories.some((row) => row.relativePath === path)
        ))
    ) {
      throw new Error('Invalid removal journal')
    }
    return manifest
  }

  async remove(id: string): Promise<void> {
    await unlink(await this.path(id))
  }
}
