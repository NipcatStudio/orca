// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memo, type ComponentProps } from 'react'

import { NativeChatMarkdown } from '../native-chat/markdown/NativeChatMarkdown'
import { usePluginPanelsStore } from '@/store/plugins/catalog/plugin-contribution-catalog'
import CommentMarkdown, { type CommentMarkdownExtension } from './CommentMarkdown'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  usePluginPanelsStore.getState().setPlugins([])
})

type MarkdownNode = { type: string; data?: { hName?: string }; children?: MarkdownNode[] }

function emphasisAsSpan(node: MarkdownNode): void {
  for (const child of node.children ?? []) {
    if (child.type === 'emphasis') {
      child.data = { hName: 'span' }
    }
    emphasisAsSpan(child)
  }
}

const markedSpans: CommentMarkdownExtension = {
  remarkPlugins: [() => emphasisAsSpan],
  sanitizeAttributes: {},
  components: {
    span: memo(function Marked({ children }: ComponentProps<'span'>) {
      return <mark>{children}</mark>
    })
  }
}

describe('word fade', () => {
  it("keeps an extension's own spans while words fade and after", () => {
    const content = 'Read *the note* now'
    const view = render(<CommentMarkdown content={content} extension={markedSpans} />)
    expect(view.container.querySelector('mark')?.textContent).toBe('the note')
    view.rerender(
      <CommentMarkdown content={content} extension={markedSpans} growing fadeFrom={0} />
    )
    expect(view.container.querySelector('mark')?.textContent).toBe('the note')
    expect(view.container.querySelectorAll('[data-word]').length).toBeGreaterThan(0)
    view.rerender(<CommentMarkdown content={content} extension={markedSpans} />)
    expect(view.container.querySelector('mark')?.textContent).toBe('the note')
  })

  it('fades words in text that a plugin split off', () => {
    const view = render(
      <CommentMarkdown
        content="Fixed in #12 then more words"
        githubRepo={{ owner: 'acme', repo: 'app' }}
        growing
        fadeFrom={9}
      />
    )
    const words = Array.from(
      view.container.querySelectorAll('[data-word]'),
      (word) => word.textContent
    )
    expect(words).toEqual(['then', 'more', 'words'])
  })

  it('keeps only a held selection of earlier words as elements, and the rest plain', () => {
    const content = 'First paragraph words.\n\nSecond paragraph words.\n\nThird new words'
    const view = render(
      <CommentMarkdown
        content={content}
        growing
        fadeFrom={content.indexOf('new')}
        fadeHold={{ from: 6, to: 22 }}
      />
    )
    const words = Array.from(
      view.container.querySelectorAll('[data-word]'),
      (word) => word.textContent
    )
    expect(words).toEqual(['paragraph', 'words.', 'new', 'words'])
  })

  it('delegates non-fade custom spans back to extension.components.span while streaming', () => {
    const onChipClick = vi.fn()
    const view = render(
      <CommentMarkdown
        content="Streaming text before chip"
        growing
        fadeFrom={0}
        extension={{
          remarkPlugins: [
            () => (tree: { children?: { children?: unknown[] }[] }) => {
              const first = tree.children?.[0]
              if (first && Array.isArray(first.children)) {
                first.children.push({
                  type: 'text',
                  value: 'chip',
                  data: { hName: 'span', hProperties: { dataCustomChip: 'true' } }
                })
              }
            }
          ],
          sanitizeAttributes: { span: ['dataCustomChip'] },
          components: {
            span: ({ node: _node, ...props }) =>
              'data-custom-chip' in props ? (
                <button type="button" onClick={onChipClick}>
                  {props.children}
                </button>
              ) : (
                <span {...props} />
              )
          }
        }}
      />
    )

    const button = view.getByRole('button', { name: 'chip' })
    fireEvent.click(button)
    expect(onChipClick).toHaveBeenCalledTimes(1)
    expect(view.container.querySelectorAll('[data-word]').length).toBeGreaterThan(0)
  })

  it('preserves clickable orca-review:// chips during streaming word fade', async () => {
    const invokeCommand = vi.fn().mockResolvedValue({ ok: true, status: 'ok', message: 'ok' })
    const reviewPlugin = {
      pluginKey: 'local.review-viewer',
      consentFingerprint: 'trust',
      name: 'App Viewer',
      version: '0.1.0',
      publisher: 'local',
      status: 'idle' as const,
      needsReconsent: false,
      isDev: true,
      official: false,
      bundled: false,
      capabilities: [],
      panels: [
        {
          id: 'review-viewer',
          title: 'App Viewer',
          tabKey: 'plugin:local.review-viewer/review-viewer' as const
        }
      ],
      commands: [
        {
          id: 'review-viewer.handleLink',
          title: 'Handle Link',
          context: 'global' as const,
          handler: { type: 'worker' as const },
          keybindings: []
        }
      ],
      hasWorker: true,
      restarts: 0
    }
    usePluginPanelsStore.getState().setPlugins([reviewPlugin])
    vi.stubGlobal('api', {
      plugins: { list: async () => [reviewPlugin], invokeCommand }
    })

    const view = render(
      <NativeChatMarkdown
        content="Ready to test [Jump QA](orca-review://jump?stage=qa-combat) now"
        variant="document"
        streaming
        fadeFrom={0}
      />
    )
    const button = view.getByRole('button', { name: 'Jump QA' })
    fireEvent.click(button)
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledTimes(1))
  })
})
