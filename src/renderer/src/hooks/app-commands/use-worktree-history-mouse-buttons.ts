import { useEffect } from 'react'
import { isBotPanelTarget } from '../../../../shared/history-swipe/history-swipe-surface-targets'
import { dispatchAppCommand } from '@/lib/app-commands/app-command-dispatch'

// A mouse's Back / Forward side buttons, as Chrome numbers them.
const HISTORY_ACTION_BY_BUTTON: Readonly<
  Record<number, 'worktree.history.back' | 'worktree.history.forward'>
> = {
  3: 'worktree.history.back',
  4: 'worktree.history.forward'
}

/**
 * Back/Forward side buttons step the same history the keyboard chord does, through the app command so
 * plugins replace it and creation layouts refuse it. A page with a history of its own claims the press
 * first (preventDefault, or stopPropagation for a streamed browser), and a <webview>'s guest never
 * reaches this document, so neither loses its own Back to the workspace behind it.
 */
export function useWorktreeHistoryMouseButtons(): void {
  useEffect(() => {
    const onMouseUp = (event: MouseEvent): void => {
      if (event.defaultPrevented || isBotPanelTarget(event.target)) {
        return
      }
      const actionId = HISTORY_ACTION_BY_BUTTON[event.button]
      if (actionId) {
        dispatchAppCommand(actionId, 'pointer')
      }
    }
    window.addEventListener('mouseup', onMouseUp)
    return () => window.removeEventListener('mouseup', onMouseUp)
  }, [])
}
