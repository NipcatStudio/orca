import { copyFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { runProcessSync } from '@orca/process-host'
import { ORCAD_WINDOWS_SECURITY_FILENAME } from '../../../../src/shared/remote-runtime/orcad-distribution/orcad-artifacts.ts'
import {
  validWindowsSecurityAddon,
  windowsSecurityAddonOutput
} from '../../native-build/windows/build-windows-security-addon.mjs'

const { PE_MACHINE, describePeMachine, readPeMachine } = createRequire(import.meta.url)(
  '../../native-build/windows/windows-pe-machine.cjs'
)

// ACL addon is required: missing it makes orcad’s data-root privacy check fail closed before Windows startup.
export function stageOrcadWindowsSecurity(
  root,
  outputDir,
  target,
  host = { platform: process.platform },
  compile = compileOrcadWindowsSecurity,
  options = {}
) {
  if (!target.startsWith('win32-')) {
    return
  }
  const arch = target.slice('win32-'.length)
  const source = windowsSecurityAddonOutput(root, arch)
  // Cross builds cannot execute the target module, so always compile from current sources.
  const canProbe = host.platform === 'win32' && arch === process.arch
  const valid = () =>
    validWindowsSecurityAddon(
      options.runtimePath ?? process.execPath,
      source,
      arch,
      options.run,
      root
    )
  if (!existsSync(source) || !canProbe || !valid()) {
    if (host.platform !== 'win32') {
      throw new Error(
        `Orcad ${target} requires the Windows security addon. On Windows, run: ` +
          `node config/scripts/native-build/windows/build-windows-security-addon.mjs --arch=${arch}`
      )
    }
    compile(root, arch, options)
    if (canProbe && !valid()) {
      throw new Error('Stale Windows security addon')
    }
  }
  const machine = readPeMachine(source)
  if (machine !== PE_MACHINE[arch]) {
    throw new Error(`Orcad ${target} Windows security addon has ${describePeMachine(machine)}`)
  }
  copyFileSync(source, join(outputDir, ORCAD_WINDOWS_SECURITY_FILENAME))
}

function compileOrcadWindowsSecurity(
  root,
  arch,
  { enabled = false, runtimePath, run = runProcessSync } = {}
) {
  const result = run({
    program: process.execPath,
    args: [
      join(root, 'config/scripts/native-build/windows/build-windows-security-addon.mjs'),
      `--arch=${arch}`,
      ...(enabled && runtimePath
        ? ['--reuse-prepared-runtime', `--node-runtime=${runtimePath}`]
        : [])
    ],
    cwd: root,
    stdio: 'inherit',
    timeoutMs: null
  })
  if (result.code !== 0) {
    throw new Error(`Windows security addon build for ${arch} failed with exit ${result.code}`)
  }
}
