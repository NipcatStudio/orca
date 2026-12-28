import { getPresentNonBlankStringFlag } from '../arguments/flags'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'

export type Flags = HandlerContext['flags']
export const option = getPresentNonBlankStringFlag

export function invalid(message: string): never {
  throw new RuntimeClientError('invalid_argument', message)
}

export function positive(flags: Flags, name: string, fallback?: number): number {
  const value = option(flags, name)
  if (value === undefined && fallback !== undefined) {
    return fallback
  }
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    invalid(`Expected a positive integer for --${name}`)
  }
  return Number(value)
}
