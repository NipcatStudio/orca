const META_ARG_KEYS = new Set([
  'bot',
  'lane',
  'lane_id',
  'laneId',
  'lane_slug',
  'laneSlug',
  'item',
  'item_uid',
  'itemUid',
  'item_number',
  'itemNumber',
  'thread_id',
  'threadId',
  'target',
  'caller',
  'wait_ms',
  'waitMs',
  'prompt',
  'ticket_id',
  'ticketId',
  'prompt_id',
  'promptId',
  'option_id',
  'optionId'
])

function asPromptString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value))
  }
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** Formats either a direct prompt or a structured `{ action, args, reason }` request into clean natural instructions for the Bot session. */
export function buildBridgePrompt(input: {
  action: string
  explicitPrompt?: string
  args: Record<string, unknown>
  reason?: string
}): { prompt: string; title: string } {
  const { action, explicitPrompt, args, reason } = input
  const taskArgs = Object.fromEntries(
    Object.entries(args).filter(([key, val]) => !META_ARG_KEYS.has(key) && val !== undefined)
  )
  const instructions =
    explicitPrompt ??
    asPromptString(taskArgs.instructions) ??
    asPromptString(taskArgs.message) ??
    undefined
  const cwd = asPromptString(taskArgs.cwd) ?? asPromptString(taskArgs.repo)
  const command = asPromptString(taskArgs.command)

  const remainingEntries = Object.entries(taskArgs).filter(
    ([key]) =>
      !(instructions && (key === 'instructions' || (!command && key === 'message'))) &&
      !(cwd && (key === 'cwd' || key === 'repo')) &&
      !(command && key === 'command')
  )

  const genericAction =
    action === 'send' ||
    action === 'orca_task' ||
    action === 'delegate_action' ||
    action === 'delegate_task' ||
    action === 'ask_bot'

  const lines: string[] = []
  if (!genericAction) {
    lines.push(`Requested action: ${action}`)
  }
  if (reason) {
    lines.push(`Reason: ${reason}`)
  }
  if (cwd) {
    lines.push(`Working directory: ${cwd}`)
  }
  if (command) {
    lines.push(`Command:\n\`\`\`sh\n${command}\n\`\`\``)
  }
  if (instructions) {
    if (lines.length > 0) {
      lines.push('')
    }
    lines.push(instructions)
  }
  if (remainingEntries.length > 0) {
    lines.push(
      `Parameters:\n\`\`\`json\n${JSON.stringify(Object.fromEntries(remainingEntries), null, 2)}\n\`\`\``
    )
  }
  const prompt = (lines.join('\n').trim() || action).trim()
  const firstHeadline = (instructions ?? reason ?? command ?? action)
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  const title = (firstHeadline || action).slice(0, 100)
  return { prompt, title }
}
