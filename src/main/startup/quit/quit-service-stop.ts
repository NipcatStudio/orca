/** Loaded only where it was installed (macOS); resolves once Orca's mapping is out. */
export function restoreDictationKeyOnQuit(): Promise<void> {
  return process.platform === 'darwin'
    ? import('../../ipc/keyboard/macos-dictation-key-remap')
        .then(({ restoreMacDictationKeyRemap }) => restoreMacDictationKeyRemap())
        .catch(() => {})
    : Promise.resolve()
}

export function stopQuitService(name: string, stop: () => void): void {
  try {
    stop()
  } catch (error) {
    console.error(`[quit] Failed to stop ${name}:`, error)
  }
}

export function closePairedPortForwardsOnQuit(): Promise<void> {
  return import('../../ports/paired-forwards/paired-port-forwards').then(
    ({ closeAllPairedPortForwards }) => closeAllPairedPortForwards()
  )
}

export function pendingInstallParkOnQuit(): Promise<void> {
  return import('../../updater/lifecycle/serve-supervisor-install-park').then(
    ({ pendingServeSupervisorQuitCommit }) => pendingServeSupervisorQuitCommit()
  )
}
