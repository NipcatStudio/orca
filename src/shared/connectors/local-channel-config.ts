import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

const SECRET_LIKE_KEY = /(?:secret|token|password|credential|private[_-]?key)/i

function isPublicConfig(config: Record<string, unknown>): boolean {
  try {
    const text = JSON.stringify(config, (key, value: unknown) => {
      if (SECRET_LIKE_KEY.test(key)) {
        throw new Error('private configuration')
      }
      return value
    })
    return new TextEncoder().encode(text).length <= 64 * 1024
  } catch {
    return false
  }
}

export const localChannelConfig = lazyZodSchema(() =>
  z
    .record(z.string(), z.unknown())
    .refine(
      isPublicConfig,
      'Use at most 64 KiB of public configuration; keep secrets in the plugin store.'
    )
)
