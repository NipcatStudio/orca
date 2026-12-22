import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute } from 'node:path'
import { readPluginCurrentPointer } from '../installation/plugin-current-pointer'

export const BUNDLED_MCP_FLAG = '--orca-plugin-mcp'

export async function assertCurrentMcpRoot(
  root: string,
  key: string,
  hash: string,
  mode: string
): Promise<void> {
  if (!isAbsolute(root) || (await realpath(root)) !== root || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error('Invalid bundled MCP root or digest')
  }
  if (mode === 'dev') {
    return
  }
  if (
    mode !== 'installed' ||
    basename(root) !== hash ||
    basename(dirname(root)) !== key ||
    (await readPluginCurrentPointer(dirname(root))) !== hash
  ) {
    throw new Error('Bundled MCP install is no longer current')
  }
}
