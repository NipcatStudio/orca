// The words an item's Activity lines put in: a changed field's name and a status, as the desktop says them.
import { botItemStatusName } from '../../../../src/shared/bots/items/bot-item-status-name'
import { BOT_ITEM_STATUSES } from '../../../../src/shared/bots/items/bot-items'
import { mobileI18n, type Translate } from '../../i18n/mobile-i18n'

export function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function fieldName(field: string, t: Translate): string {
  if (field === 'externalSync') {
    return t('bots.items.sync.title', 'External sync')
  }
  if (field === 'doneMeans') {
    return mobileI18n.language === 'en' || mobileI18n.exists('bots.items.field.doneMeansLower')
      ? t('bots.items.field.doneMeansLower', 'done means')
      : t('bots.items.field.doneMeans', 'Done means')
  }
  return field === 'description'
    ? t('bots.items.field.description', 'description')
    : t('bots.items.field.title', 'title')
}

export function statusWord(value: unknown, t: Translate): string {
  const status = BOT_ITEM_STATUSES.find((entry) => entry === value)
  return status ? botItemStatusName(status, t) : str(value)
}
