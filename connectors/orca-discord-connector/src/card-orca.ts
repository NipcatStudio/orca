import { cardId, readArchive, writeArchive } from './cards.ts'
import { confirmedEdit } from './card-done.ts'
import { META_ORCA, META_ORCA_ECHO } from './card-format.ts'
import type { State } from './state.ts'

// The owner's reply is already echoed above the card, so the card only points at it.
export function orcaConfirmedEdit(prompt: string, reply?: string, archiveId?: string) {
  const summary = reply ? META_ORCA_ECHO : META_ORCA
  return confirmedEdit({ prompt, answer: reply ?? '', origin: 'orca', summary }, archiveId)
}

export function orcaArchiveEdit(
  state: State,
  group: string,
  input: { prompt: string; reply?: string; channel: string; message: string }
) {
  const existing = readArchive(state, cardId(group))
  const summary = input.reply ? META_ORCA_ECHO : META_ORCA
  const id = writeArchive(state, group, {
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
  return orcaConfirmedEdit(input.prompt, input.reply, id)
}
