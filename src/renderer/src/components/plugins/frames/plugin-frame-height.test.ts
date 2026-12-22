// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { FRAME_EVENTS } from '../../../../../shared/plugins/frames/plugin-frame-bridge'
import { pluginEvent } from '../../../../../shared/plugins/frames/plugin-protocol'
import {
  createPluginFrameEnvelopeHandler,
  createPluginFrameMessageHandler
} from './plugin-frame-host'

it('accepts bounded numeric heights from the mounted frame only, including later shrinkage', () => {
  const heights: number[] = []
  const handle = createPluginFrameMessageHandler({
    surface: 'panel',
    getFrameWindow: () => window,
    getSessionToken: () => null,
    onContentHeight: (height) => heights.push(height)
  })
  const send = (value: unknown, source: MessageEventSource | null = window): void =>
    handle(
      new MessageEvent('message', { source, data: pluginEvent(FRAME_EVENTS.contentHeight, value) })
    )

  send(900, null)
  const { port1, port2 } = new MessageChannel()
  send(900, port1)
  port1.close()
  port2.close()
  for (const malformed of [null, -1, 0, Number.NaN, Infinity, '900', { height: 900 }]) {
    send(malformed)
  }
  send(712.25)
  send(16_384)
  send(Number.MAX_VALUE)
  send(1)
  expect(heights).toEqual([713, 16_384, 16_384, 1])
})

it('requests height reports only for embedded panels on the guest transport', () => {
  const replies: unknown[] = []
  const guest = {
    postMessage: (message: unknown) => {
      replies.push(message)
    }
  }
  const options = {
    surface: 'panel' as const,
    getFrameWindow: () => guest,
    getSessionToken: () => null
  }
  const ready = pluginEvent(FRAME_EVENTS.ready, {})
  const context = { userActivation: false, transport: 'guest' as const }
  createPluginFrameEnvelopeHandler(options)(ready, context)
  createPluginFrameEnvelopeHandler({ ...options, onContentHeight: () => {} })(ready, context)
  expect(replies[0]).not.toHaveProperty('payload.autoHeight')
  expect(replies[1]).toMatchObject({ event: FRAME_EVENTS.hello, payload: { autoHeight: true } })
})
