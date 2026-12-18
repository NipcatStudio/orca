import type { SendRecipientWarning } from './recipient-routing'

export function withSendReceiptWarnings<T extends object>(
  warnings: SendRecipientWarning[],
  receipt: T
): T & { warnings?: SendRecipientWarning[] } {
  return warnings.length > 0 ? { ...receipt, warnings } : receipt
}
