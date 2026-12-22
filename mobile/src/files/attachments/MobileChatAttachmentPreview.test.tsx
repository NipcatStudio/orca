import { Buffer } from 'node:buffer'
import { createElement } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import type { RpcResponse } from '../../transport/rpc/rpc-wire-types'
import { MOBILE_HTML_PREVIEW_SANDBOX } from '../preview/documents/MobileHtmlPreview'
import { MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES } from './mobile-chat-attachment-html'
import { MobileChatAttachmentPreview } from './MobileChatAttachmentPreview'

const writeTextMock = vi.hoisted(() => vi.fn<(value: string) => Promise<void>>())
const backMock = vi.hoisted(() => vi.fn())
const clientRef = vi.hoisted(() => ({ current: null as RpcClient | null }))

vi.mock('react-native', () => {
  const React = require('react')
  const Pressable = ({
    children,
    style,
    ...props
  }: {
    children?: unknown
    style?: unknown
    [key: string]: unknown
  }) =>
    React.createElement(
      'Pressable',
      {
        ...props,
        style: typeof style === 'function' ? style({ pressed: false }) : style
      },
      typeof children === 'function' ? children({ pressed: false }) : children
    )
  class AnimatedValue {
    interpolate() {
      return '0deg'
    }
    setValue() {}
  }
  return {
    AccessibilityInfo: {
      isReduceMotionEnabled: () => Promise.resolve(false),
      addEventListener: () => ({ remove: () => {} })
    },
    ActivityIndicator: 'ActivityIndicator',
    Animated: {
      Value: AnimatedValue,
      View: 'AnimatedView',
      loop: () => ({ start: () => {}, stop: () => {} }),
      timing: () => ({ start: () => {}, stop: () => {} })
    },
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
    Easing: { linear: (value: number) => value },
    Pressable,
    ScrollView: 'ScrollView',
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Text: 'Text',
    View: 'View',
    Platform: { OS: 'ios', select: (options: Record<string, unknown>) => options.ios }
  }
})

vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 })
}))

vi.mock('lucide-react-native', () => ({
  ChevronDown: 'ChevronDown',
  ChevronLeft: 'ChevronLeft',
  CircleAlert: 'CircleAlert',
  SearchX: 'SearchX',
  WifiOff: 'WifiOff'
}))

vi.mock('../../components/motion/css-transition', () => ({
  MotionView: 'View',
  cssTransition: () => ({})
}))

vi.mock('../../components/motion/page-motion', () => ({
  useMotionState: () => ({ ref: () => {}, style: {} })
}))

vi.mock('../../navigation/workspace-route-handoff', () => ({
  useWorkspaceRouteHandoff: () => ({
    back: backMock,
    push: vi.fn(),
    navigate: vi.fn(),
    replace: vi.fn()
  })
}))

vi.mock('../../worktree/execution-hosts/use-workspace-client', () => ({
  useWorkspaceClient: () => ({ client: clientRef.current, state: 'connected' })
}))

vi.mock('../../platform/clipboard/clipboard', () => ({
  useClipboardWriter: () => ({ writeText: writeTextMock })
}))

vi.mock('../../host-update-notice/HostUpdateNotice', () => ({
  HostUpdateNotice: 'HostUpdateNotice'
}))

const TEST_SNAPSHOT = 'b'.repeat(64)
const TEST_RUNTIME_ID = 'runtime-1'

function createAttachmentRpcClient(
  readChunk: (params: { offset: number; length: number }) => Promise<Uint8Array> | Uint8Array
): RpcClient {
  return {
    async sendRequest(method, params): Promise<RpcResponse> {
      if (method === 'status.get') {
        return {
          id: 'status-reply',
          ok: true,
          _meta: { runtimeId: TEST_RUNTIME_ID },
          result: { capabilities: ['native-chat.text-attachment-read.v1'] }
        }
      }
      if (method === 'agentSessionAttachment.readTextChunk') {
        const request = params as { offset: number; length: number }
        const full = await readChunk(request)
        const slice = full.subarray(request.offset, request.offset + request.length)
        return {
          id: 'chunk-reply',
          ok: true,
          _meta: { runtimeId: TEST_RUNTIME_ID },
          result: {
            snapshot: TEST_SNAPSHOT,
            size: full.length,
            contentBase64: Buffer.from(slice).toString('base64'),
            bytesRead: slice.length,
            eof: request.offset + slice.length === full.length
          }
        }
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    },
    subscribe: () => () => {},
    updateTerminalSubscriptionViewport: () => {},
    getState: () => 'connected',
    getReconnectAttempt: () => 0,
    getLastConnectedAt: () => 1000,
    getLastInboundAt: () => null,
    getGeneration: () => 1,
    onStateChange: () => () => {},
    notifyForeground: () => {},
    close: () => {}
  }
}

let tree: ReactTestRenderer | null = null

afterEach(() => {
  if (tree) {
    const mounted = tree
    act(() => mounted.unmount())
    tree = null
  }
  clientRef.current = null
  writeTextMock.mockReset()
  backMock.mockReset()
})

async function flushEffects() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function renderPreview(absolutePath: string) {
  act(() => {
    tree = create(
      createElement(MobileChatAttachmentPreview, {
        params: {
          hostId: 'host-1',
          worktreeId: 'wt-1',
          source: 'chatAttachment',
          absolutePath
        }
      })
    )
  })
}

const isHost = (node: { type: unknown }, name: string): boolean => node.type === name

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : textContent(child)))
    .join('')
}

function findAllText(root: ReactTestInstance): string[] {
  return root.findAll((node) => isHost(node, 'Text')).map((node) => textContent(node))
}

function findTabs(root: ReactTestInstance): ReactTestInstance[] {
  return root.findAll(
    (node) => typeof node.type === 'string' && node.props.accessibilityRole === 'tab'
  )
}

function findButtonByLabel(root: ReactTestInstance, label: string): ReactTestInstance {
  return root.find(
    (node) =>
      isHost(node, 'Pressable') &&
      node.findAll((child) => isHost(child, 'Text') && textContent(child) === label).length > 0
  )
}

describe('MobileChatAttachmentPreview', () => {
  it('renders .html and .htm attachments in sandboxed MobileHtmlPreview by default and toggles to Source', async () => {
    const html = '<!doctype html><html><body><main>Report</main></body></html>'
    clientRef.current = createAttachmentRpcClient(() => Buffer.from(html, 'utf8'))

    renderPreview('/tmp/agent-session-attachments/11111111-1111-1111-1111-111111111111/report.html')
    await flushEffects()

    const iframe = tree!.root.find((node) => node.type === 'iframe')
    expect(iframe.props.srcDoc).toBe(html)
    expect(iframe.props.sandbox).toBe(MOBILE_HTML_PREVIEW_SANDBOX)
    expect(iframe.props.referrerPolicy).toBe('no-referrer')

    const tabs = findTabs(tree!.root)
    expect(tabs).toHaveLength(2)
    expect(tabs[0]?.props.accessibilityState?.selected).toBe(true)
    expect(tabs[1]?.props.accessibilityState?.selected).toBe(false)

    act(() => {
      tabs[1]!.props.onPress()
    })
    await flushEffects()

    expect(tree!.root.findAll((node) => node.type === 'iframe')).toHaveLength(0)
    const sourceSegments = tree!.root
      .findAll((node) => node.props.testID === 'attachment-text-segment')
      .map((node) => textContent(node))
    expect(sourceSegments.join('\n')).toContain('Report')

    act(() => {
      findTabs(tree!.root)[0]!.props.onPress()
    })
    await flushEffects()

    expect(tree!.root.findAll((node) => node.type === 'iframe')).toHaveLength(1)

    act(() => {
      tree!.unmount()
    })
    tree = null

    renderPreview('/tmp/agent-session-attachments/11111111-1111-1111-1111-111111111111/index.HTM')
    await flushEffects()

    expect(tree!.root.find((node) => node.type === 'iframe').props.srcDoc).toBe(html)
    expect(findTabs(tree!.root)).toHaveLength(2)
  })

  it('keeps raw source view without preview tabs for non-HTML attachments', async () => {
    const json = '{"ok":true}'
    clientRef.current = createAttachmentRpcClient(() => Buffer.from(json, 'utf8'))

    renderPreview('/tmp/agent-session-attachments/11111111-1111-1111-1111-111111111111/data.json')
    await flushEffects()

    expect(findTabs(tree!.root)).toHaveLength(0)
    expect(tree!.root.findAll((node) => node.type === 'iframe')).toHaveLength(0)
    const segments = tree!.root
      .findAll((node) => node.props.testID === 'attachment-text-segment')
      .map((node) => textContent(node))
    expect(segments.join('')).toContain(json)
  })

  it('falls back to raw source view without tabs for > 512 KiB HTML attachments', async () => {
    const prefix = Buffer.from('<html><body>large-start\n', 'utf8')
    const oversized = Buffer.concat([
      prefix,
      Buffer.alloc(MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES + 1 - prefix.length, 0x78)
    ])
    clientRef.current = createAttachmentRpcClient(() => oversized)

    renderPreview('/tmp/agent-session-attachments/11111111-1111-1111-1111-111111111111/big.html')
    await flushEffects()

    expect(findTabs(tree!.root)).toHaveLength(0)
    expect(tree!.root.findAll((node) => node.type === 'iframe')).toHaveLength(0)
    expect(findAllText(tree!.root)).toContain('File too large for mobile preview')
    expect(
      tree!.root.findAll((node) => node.props.testID === 'attachment-text-segment').length
    ).toBeGreaterThan(0)
  })

  it('falls back gracefully for NUL-byte and invalid UTF-8 HTML attachments', async () => {
    // NUL byte in block 0 triggers AttachmentTextSource readError and shows alert without crashing.
    clientRef.current = createAttachmentRpcClient(() => Buffer.from('<html>\0</html>', 'utf8'))
    renderPreview(
      '/tmp/agent-session-attachments/11111111-1111-1111-1111-111111111111/nul-head.html'
    )
    await flushEffects()

    expect(findTabs(tree!.root)).toHaveLength(0)
    expect(tree!.root.findAll((node) => node.type === 'iframe')).toHaveLength(0)
    expect(findAllText(tree!.root)).toContain(
      'This file cannot be previewed as text. Save it to open it in another app.'
    )

    act(() => {
      tree!.unmount()
    })
    tree = null

    // NUL byte past block 0 falls back via loader invalid notice to source view without tabs.
    const lateNul = Buffer.concat([
      Buffer.from('<html><body>ok\n', 'utf8'),
      Buffer.alloc(20_000, 0x61),
      Buffer.from('\0</body></html>', 'utf8')
    ])
    clientRef.current = createAttachmentRpcClient(() => lateNul)
    renderPreview(
      '/tmp/agent-session-attachments/11111111-1111-1111-1111-111111111111/nul-late.html'
    )
    await flushEffects()

    expect(findTabs(tree!.root)).toHaveLength(0)
    expect(tree!.root.findAll((node) => node.type === 'iframe')).toHaveLength(0)
    expect(findAllText(tree!.root)).toContain('Binary preview unavailable')
    expect(
      tree!.root.findAll((node) => node.props.testID === 'attachment-text-segment').length
    ).toBeGreaterThan(0)

    act(() => {
      tree!.unmount()
    })
    tree = null

    // Invalid UTF-8 past block 0 also falls back cleanly to raw source view.
    const lateInvalidUtf8 = Buffer.concat([
      Buffer.from('<html><body>ok\n', 'utf8'),
      Buffer.alloc(20_000, 0x61),
      Uint8Array.from([0xff, 0xfe]),
      Buffer.from('</body></html>', 'utf8')
    ])
    clientRef.current = createAttachmentRpcClient(() => lateInvalidUtf8)
    renderPreview(
      '/tmp/agent-session-attachments/11111111-1111-1111-1111-111111111111/bad-utf8.html'
    )
    await flushEffects()

    expect(findTabs(tree!.root)).toHaveLength(0)
    expect(tree!.root.findAll((node) => node.type === 'iframe')).toHaveLength(0)
    expect(findAllText(tree!.root)).toContain('Binary preview unavailable')
  })

  it('preserves Copy and Retry actions for HTML attachments', async () => {
    let shouldFail = true
    const html = '<!doctype html><html><body>Recovered</body></html>'
    writeTextMock.mockResolvedValue(undefined)
    clientRef.current = createAttachmentRpcClient(() => {
      if (shouldFail) {
        throw new Error('temporary read failure')
      }
      return Buffer.from(html, 'utf8')
    })

    renderPreview('/tmp/agent-session-attachments/11111111-1111-1111-1111-111111111111/retry.html')
    await flushEffects()

    expect(tree!.root.findAll((node) => node.type === 'iframe')).toHaveLength(0)
    expect(findAllText(tree!.root)).toContain('temporary read failure')

    shouldFail = false
    act(() => {
      findButtonByLabel(tree!.root, 'Retry').props.onPress()
    })
    await flushEffects()

    const iframe = tree!.root.find((node) => node.type === 'iframe')
    expect(iframe.props.srcDoc).toBe(html)

    await act(async () => {
      findButtonByLabel(tree!.root, 'Copy').props.onPress()
      await Promise.resolve()
    })
    await flushEffects()

    expect(writeTextMock).toHaveBeenCalledWith(html)
  })
})
