import { isAvailableChannelSource } from '../../connectors/external-conversation-link'
import type { RefinementCtx } from 'zod'

type LocalChannelSubject = {
  main?: string
  contributes: {
    localChannels: { source: string; settingsPanelId?: string }[]
    panels: { id: string }[]
  }
  capabilities: { kind: string }[]
}

/** A contributed local channel needs a worker, consent, a unique source and a real settings panel. */
export function validateLocalChannels(manifest: LocalChannelSubject, ctx: RefinementCtx): void {
  const { localChannels, panels } = manifest.contributes
  const seen = new Set<string>()
  for (const [index, channel] of localChannels.entries()) {
    if (!isAvailableChannelSource(channel.source)) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributes', 'localChannels', index, 'source'],
        message: 'reserved or invalid local channel source'
      })
    }
    if (seen.has(channel.source)) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributes', 'localChannels', index, 'source'],
        message: `duplicate local channel source: ${channel.source}`
      })
    }
    seen.add(channel.source)
    if (
      channel.settingsPanelId !== undefined &&
      !panels.some((panel) => panel.id === channel.settingsPanelId)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributes', 'localChannels', index, 'settingsPanelId'],
        message: `no contributed panel named ${channel.settingsPanelId}`
      })
    }
  }
  if (localChannels.length === 0) {
    return
  }
  if (!manifest.main) {
    ctx.addIssue({
      code: 'custom',
      path: ['main'],
      message: 'required when contributes.localChannels is non-empty'
    })
  }
  if (!manifest.capabilities.some((capability) => capability.kind === 'bots:channel')) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributes', 'localChannels'],
      message: 'needs the "bots:channel" capability, which is how the worker serves a channel'
    })
  }
}
