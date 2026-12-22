import { defineFixture } from '../../component-fixtures/component-fixture'
import { i18n, loadRendererUiLanguage } from '../../i18n/i18n'
import { makeTestBot } from '../../../../shared/bots/bot.test-fixture'
import type { BotLaneView } from '../../../../shared/bots/bot-lanes'
import { BotLaneDialog } from './BotLaneDialog'

const fixtureBot = makeTestBot({
  id: 'bot-fixture',
  name: 'Coordinator',
  agent: 'antigravity'
})

const driftingLane: BotLaneView = {
  id: 'lane-drift',
  botId: fixtureBot.id,
  homeOf: 'owner',
  slug: 'release-ops',
  name: '发版协调专线',
  purpose: '跟进发版门禁、变更日志与回归验证',
  charter: '统一收敛发版检查项，仅在阻塞决策时升级提醒。',
  charterRevision: 1,
  currentChatId: 'chat-drift',
  currentSessionId: 'chat-drift',
  activeAgent: 'codex',
  activeModel: 'gpt-5.4',
  matchesDefaults: false,
  state: 'active',
  sortOrder: 1,
  version: 2,
  createdAt: 1,
  updatedAt: 2
}

export const engineDriftZh = defineFixture({
  width: 540,
  render: () => (
    <div className="h-[640px] bg-background">
      <BotLaneDialog
        bot={fixtureBot}
        mode={{ kind: 'edit', lane: driftingLane }}
        onClose={() => {}}
      />
    </div>
  ),
  interact: async () => {
    await loadRendererUiLanguage('zh')
    await i18n.changeLanguage('zh')
    await new Promise((resolve) => setTimeout(resolve, 120))

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
    const notice = document.querySelector<HTMLElement>('[data-testid="lane-engine-drift-notice"]')
    if (!dialog || !notice) {
      throw new Error('Expected dialog and lane-engine-drift-notice to render')
    }
    if (!notice.textContent?.includes('当前活跃会话运行在')) {
      throw new Error(`Expected Chinese drift copy, received: ${notice.textContent ?? ''}`)
    }
    if (
      dialog.scrollWidth > dialog.clientWidth + 1 ||
      notice.scrollWidth > notice.clientWidth + 1
    ) {
      throw new Error(
        `Horizontal overflow detected (dialog ${dialog.scrollWidth}/${dialog.clientWidth}, notice ${notice.scrollWidth}/${notice.clientWidth})`
      )
    }
  }
})
