/** A failed watch unwinds the same subscriptions as a successful watch's release. */
export function registerWatch(register: (cleanup: DisposableStack) => void): () => void {
  const cleanup = new DisposableStack()
  try {
    register(cleanup)
    return () => cleanup.dispose()
  } catch (error) {
    cleanup.dispose()
    throw error
  }
}
