export function botItemEventId(id: number): string {
  return `e${id}`
}

/** `e41` or `41`; null for anything else. */
export function parseBotItemEventId(value: string): number | null {
  const match = /^e?(\d+)$/.exec(value.trim())
  return match ? Number(match[1]) : null
}
