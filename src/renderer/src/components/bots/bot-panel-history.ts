import type { HistorySwipeDirection } from '#shared/history-swipe/history-swipe-gesture'
import { setBotConnectorMissingHandler } from '../../lib/bots/settings/bot-connector-page'
import type { BotSettingsPlace } from '../../lib/bots/settings/bot-settings-place'
import type { BotSettingsLeaveGuards } from './settings-view/bot-settings-leave-guard'

export type PanelEntry =
  | { tab: 'bot-activity'; itemUid?: string; settings?: BotSettingsPlace }
  | { tab: 'bot-connectors'; rowKey: string | null }
  | { tab: 'explorer'; root: string | undefined }
  | { tab: 'bot-people' | 'bot-chats' }

type Stack = { entries: PanelEntry[]; index: number }
type Panel = { key: string; show: (entry: PanelEntry) => void }

function same(a: PanelEntry | undefined, b: PanelEntry): boolean {
  if (a?.tab !== b.tab) {
    return false
  }
  switch (a.tab) {
    case 'bot-activity':
      return (
        b.tab === 'bot-activity' &&
        a.itemUid === b.itemUid &&
        a.settings?.page === b.settings?.page &&
        (a.settings?.memoryTab === 'history') === (b.settings?.memoryTab === 'history')
      )
    case 'bot-connectors':
      return b.tab === 'bot-connectors' && a.rowKey === b.rowKey
    case 'explorer':
      return b.tab === 'explorer' && a.root === b.root
    case 'bot-chats':
    case 'bot-people':
      return true
  }
}

function parentOf(current: PanelEntry, next: PanelEntry): boolean {
  if (current.tab === 'bot-connectors') {
    return next.tab === 'bot-connectors' && !next.rowKey
  }
  if (current.tab !== 'bot-activity' || next.tab !== 'bot-activity' || next.itemUid) {
    return false
  }
  return !next.settings || (!!current.settings && next.settings.page === null)
}

export class BotPanelHistory {
  private stacks = new Map<string, Stack>()
  private listeners = new Set<() => void>()
  private panel: Panel | null = null
  private guards: BotSettingsLeaveGuards | null = null
  private isNavigating = false
  private pending: Panel | null = null

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  private emit(): void {
    this.listeners.forEach((listener) => listener())
  }

  attach(panel: Panel): () => void {
    this.panel = panel
    this.emit()
    return () => {
      if (this.panel === panel) {
        this.panel = null
        this.pending = null
        this.emit()
      }
    }
  }

  registerGuards(guards: BotSettingsLeaveGuards): () => void {
    this.guards = guards
    return () => {
      if (this.guards === guards) {
        this.guards = null
      }
    }
  }

  current(key: string): PanelEntry | undefined {
    const stack = this.stacks.get(key)
    return stack?.entries[stack.index]
  }

  availability(): Record<HistorySwipeDirection, boolean> {
    const stack = this.panel && this.stacks.get(this.panel.key)
    return {
      back: !!stack && stack.index > 0,
      forward: !!stack && stack.index + 1 < stack.entries.length
    }
  }

  visit(key: string, entry: PanelEntry): void {
    if (this.panel?.key !== key || this.isNavigating) {
      return
    }
    const stack = this.stacks.get(key) ?? { entries: [], index: -1 }
    const current = stack.entries[stack.index]
    if (same(current, entry)) {
      return
    }
    if (current && parentOf(current, entry) && same(stack.entries[stack.index - 1], entry)) {
      stack.index--
    } else {
      stack.entries = stack.entries.slice(0, stack.index + 1)
      stack.entries.push(entry)
      if (stack.entries.length > 50) {
        stack.entries.shift()
      }
      stack.index = stack.entries.length - 1
    }
    this.stacks.set(key, stack)
    this.emit()
  }

  // Replace a missing destination in place, keeping both branches reachable.
  missing(key: string, invalid: PanelEntry, parent: PanelEntry): void {
    const stack = this.stacks.get(key)
    if (!stack || !same(stack.entries[stack.index], invalid)) {
      return
    }
    stack.entries[stack.index] = parent
    if (same(stack.entries[stack.index + 1], parent)) {
      stack.entries.splice(stack.index + 1, 1)
    }
    if (same(stack.entries[stack.index - 1], parent)) {
      stack.entries.splice(stack.index, 1)
      stack.index--
    }
    this.emit()
  }

  async navigate(direction: HistorySwipeDirection): Promise<boolean> {
    const panel = this.panel
    if (!panel || this.pending || this.isNavigating || !this.availability()[direction]) {
      return false
    }
    const stack = this.stacks.get(panel.key)!
    const current = stack.entries[stack.index]
    const index = stack.index + (direction === 'back' ? -1 : 1)
    if (current.tab === 'bot-activity' && current.settings && this.guards) {
      this.pending = panel
      try {
        if (
          !(await this.guards.ask()) ||
          this.panel !== panel ||
          this.current(panel.key) !== current
        ) {
          return false
        }
      } finally {
        if (this.pending === panel) {
          this.pending = null
        }
      }
    }
    this.isNavigating = true
    try {
      panel.show(stack.entries[index])
      stack.index = index
    } finally {
      this.isNavigating = false
    }
    this.emit()
    return true
  }
}

export const botPanelHistory = new BotPanelHistory()

setBotConnectorMissingHandler((ownerKey, removedRowKey) => {
  botPanelHistory.missing(
    ownerKey,
    { tab: 'bot-connectors', rowKey: removedRowKey },
    { tab: 'bot-connectors', rowKey: null }
  )
})

// Each group's open item's member for the app session, beside the walk's own memory of the item: a
// workspace switch remounts the panel, and a paired member whose computer is offline is read only
// while held.
export const heldGroupByWalk = new Map<string, string>()

export function writeHeldGroupKey(walkKey: string, heldKey: string | null): void {
  if (heldKey === null) {
    heldGroupByWalk.delete(walkKey)
  } else {
    heldGroupByWalk.set(walkKey, heldKey)
  }
}
