// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { BotItemMarkdown } from '@/components/bots/items/BotItemMarkdown'
import { useAppStore } from '@/store'
import { usePluginPanelsStore } from '@/store/plugins/catalog/plugin-contribution-catalog'
import type { PluginHostListEntry } from '../../../../../shared/plugins/plugin-list-entry'
import { NativeChatMarkdown } from './NativeChatMarkdown'

function makeReviewPlugin(status: PluginHostListEntry['status'] = 'idle'): PluginHostListEntry {
  return {
    pluginKey: 'local.review-viewer',
    consentFingerprint: 'trust',
    name: 'App Viewer',
    version: '0.1.0',
    publisher: 'local',
    status,
    needsReconsent: false,
    isDev: true,
    official: false,
    bundled: false,
    capabilities: [],
    panels: [
      {
        id: 'review-viewer',
        title: 'App Viewer',
        icon: 'layers',
        tabKey: 'plugin:local.review-viewer/review-viewer'
      }
    ],
    commands: [
      {
        id: 'review-viewer.handleLink',
        title: 'App Viewer: Handle Review Link',
        context: 'global',
        handler: { type: 'worker' },
        keybindings: []
      }
    ],
    hasWorker: true,
    restarts: 0
  }
}

beforeEach(() => {
  usePluginPanelsStore.getState().setPlugins([makeReviewPlugin('idle')])
  useAppStore.setState({
    activeWorktreeId: 'wt-1',
    rightSidebarOpen: false,
    rightSidebarTab: 'explorer'
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  usePluginPanelsStore.getState().setPlugins([])
})

describe('native chat review links', () => {
  it('renders clickable chips in bot chat and item markdown, opening App Viewer and invoking command', async () => {
    const invokeCommand = vi.fn().mockResolvedValue({ ok: true, status: 'ok', message: 'Jumped' })
    vi.stubGlobal('api', {
      plugins: {
        list: async () => [makeReviewPlugin('idle')],
        invokeCommand
      }
    })

    const chatView = render(
      <NativeChatMarkdown
        content="Review ready: [Jump QA](orca-review://jump?project=demoapp&stage=qa-combat&commit=abc1234)"
        variant="document"
      />
    )
    const button = chatView.getByRole('button', { name: 'Jump QA' })
    expect(button.getAttribute('data-orca-review-verb')).toBe('jump')

    fireEvent.click(button)
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledTimes(1))

    expect(useAppStore.getState().rightSidebarTab).toBe('plugin:local.review-viewer/review-viewer')
    expect(useAppStore.getState().rightSidebarOpen).toBe(true)
    expect(invokeCommand).toHaveBeenCalledWith({
      pluginKey: 'local.review-viewer',
      commandId: 'review-viewer.handleLink',
      args: expect.objectContaining({
        verb: 'jump',
        project: 'demoapp',
        stage: 'qa-combat',
        commit: 'abc1234',
        workspaceId: 'wt-1'
      })
    })

    const itemView = render(
      <BotItemMarkdown text="Launch build: [Launch Client](review://launch?project=demoapp&build=1042)" />
    )
    const itemButton = itemView.getByRole('button', { name: 'Launch Client' })
    fireEvent.click(itemButton)
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledTimes(2))
    expect(invokeCommand).toHaveBeenLastCalledWith({
      pluginKey: 'local.review-viewer',
      commandId: 'review-viewer.handleLink',
      args: expect.objectContaining({
        verb: 'launch',
        project: 'demoapp',
        build: '1042'
      })
    })
  })

  it('degrades gracefully to plain text when review-viewer plugin is missing or disabled', () => {
    usePluginPanelsStore.getState().setPlugins([makeReviewPlugin('disabled')])
    const disabledView = render(
      <NativeChatMarkdown
        content="Open [Jump QA](orca-review://jump?stage=qa-combat) now."
        variant="document"
      />
    )
    expect(disabledView.queryByRole('button')).toBeNull()
    expect(disabledView.container.textContent).toBe('Open Jump QA now.')

    usePluginPanelsStore.getState().setPlugins([])
    const missingView = render(
      <NativeChatMarkdown content="Open [Panel](orca-review://panel)." variant="document" />
    )
    expect(missingView.queryByRole('button')).toBeNull()
    expect(missingView.container.textContent).toBe('Open Panel.')
  })

  it('does not render chips for rejected unsafe URIs and surfaces command errors without crashing', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => '')
    const invokeCommand = vi.fn().mockRejectedValue(new Error('worker offline'))
    vi.stubGlobal('api', {
      plugins: {
        list: async () => [makeReviewPlugin('idle')],
        invokeCommand
      }
    })

    const view = render(
      <NativeChatMarkdown
        content="Unsafe [Bad](orca-review://jump?target=$(whoami)) vs Valid [Open](orca-review://panel)."
        variant="document"
      />
    )
    expect(view.queryByRole('button', { name: 'Bad' })).toBeNull()
    const openBtn = view.getByRole('button', { name: 'Open' })
    fireEvent.click(openBtn)
    await waitFor(() => expect(errorToast).toHaveBeenCalledWith('worker offline'))
  })
})
