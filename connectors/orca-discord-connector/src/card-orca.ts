import { cardId, readArchive } from './cards.ts'
import { confirmedEdit, writeConfirmation } from './card-done.ts'
import { META_ORCA, META_ORCA_ECHO } from './card-format.ts'
import { doneV2 } from './card-v2.ts'
import type { State } from './state.ts'

// The owner's reply is already echoed above the card, so the card only points at it.
export function orcaConfirmedEdit(prompt: string, reply?: string, archiveId?: string, v2 = false) {
  const summary = reply ? META_ORCA_ECHO : META_ORCA
  const done = { prompt, answer: reply ?? '', origin: 'orca' as const, summary }
  return v2 ? doneV2(done, archiveId) : confirmedEdit(done, archiveId)
}

export function orcaArchiveEdit(
  state: State,
  group: string,
  input: { prompt: string; reply?: string; channel: string; message: string },
  v2 = false
) {
  const existing = readArchive(state, cardId(group))
  const summary = input.reply ? META_ORCA_ECHO : META_ORCA
  const id = writeConfirmation(state, group, {
    prompt: input.prompt,
    context: existing?.context ?? '',
    questions: existing?.questions ?? [],
    answer: input.reply ?? '',
    summary,
    footer: summary,
    selected: existing?.selected ?? [],
    origin: 'orca',
    channel: input.channel,
    message: input.message
  })
  return orcaConfirmedEdit(input.prompt, input.reply, id, v2)
}
