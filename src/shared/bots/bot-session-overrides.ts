/** Optional new-topic launch overrides; absent or blank fields inherit the Bot/Lane defaults. */
export type BotSessionOverrides = {
  agent?: string
  model?: string
  effort?: string
}
