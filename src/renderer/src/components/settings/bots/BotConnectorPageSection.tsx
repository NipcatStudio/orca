import type React from 'react'
import { openBotConnectorPage } from '@/components/bots/connectors/bot-connector-page'
import { hasVisibleOverlay } from '@/lib/overlay-interaction/visible-overlay'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'

/** The full settings page defers Escape to this section while a detail is open. */
export function BotConnectorPageSection({
  page,
  children
}: {
  page: string | null
  children: React.ReactNode
}): React.JSX.Element {
  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (
      event.key === 'Escape' &&
      page !== null &&
      !event.defaultPrevented &&
      !isImeOwnedKeyboardEvent(event) &&
      event.target instanceof Node &&
      event.currentTarget.contains(event.target) &&
      !hasVisibleOverlay()
    ) {
      event.preventDefault()
      openBotConnectorPage(null)
    }
  }
  return (
    <section
      data-connector-detail={page !== null ? '' : undefined}
      className="flex flex-col gap-0.5"
      onKeyDown={onKeyDown}
    >
      {children}
    </section>
  )
}
