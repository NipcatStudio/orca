// Deterministic mechanical-seam conflict resolvers for Nipcat Bot Focus mode.
// Zero external dependencies so replay can run before `pnpm install`.

function countMatches(text, pattern) {
  const re = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  )
  return [...text.matchAll(re)].length
}

function insertOnceAfterAnchor(ours, { alreadyPresent, anchor, insertion }) {
  if (alreadyPresent.test(ours)) {
    return { ok: false, reason: 'already-mounted-or-duplicate' }
  }
  const matches = countMatches(ours, anchor)
  if (matches !== 1) {
    return { ok: false, reason: `expected unique anchor, found ${matches}` }
  }
  const next = ours.replace(anchor, (match) => `${match}${insertion}`)
  if (next === ours || !alreadyPresent.test(next)) {
    return { ok: false, reason: 'insertion-did-not-apply' }
  }
  return { ok: true, content: next }
}

/** Strict allowlist of provably mechanical Nipcat Bot Focus seams safe for deterministic auto-resolve. */
export const BOT_FOCUS_MECHANICAL_SEAMS = Object.freeze({
  'src/shared/bots-global-settings.ts': (ours) =>
    insertOnceAfterAnchor(ours, {
      alreadyPresent: /\bnipcatBotFocusEnabled\s*\?\s*:\s*boolean\b/u,
      anchor: /^[ \t]*botFollowUps\?:\s*'steer'\s*\|\s*'queue'[ \t]*$/mu,
      insertion:
        '\n  /** Nipcat Bot focus mode: on unless explicitly set to `false`. */\n  nipcatBotFocusEnabled?: boolean'
    }),

  'src/main/runtime/construction/runtime-store-contract.ts': (ours) =>
    insertOnceAfterAnchor(ours, {
      alreadyPresent:
        /\bnipcatBotFocusEnabled\s*\?\s*:\s*GlobalSettings\['nipcatBotFocusEnabled'\]/u,
      anchor: /^[ \t]*botFollowUps\?:\s*GlobalSettings\['botFollowUps'\][ \t]*$/mu,
      insertion: "\n    nipcatBotFocusEnabled?: GlobalSettings['nipcatBotFocusEnabled']"
    }),

  'src/renderer/src/components/settings/bots/BotsSettingsPane.tsx': (ours) => {
    if (ours.includes('NipcatBotFocusRow')) {
      return { ok: false, reason: 'already-mounted-or-duplicate' }
    }
    const importStep = insertOnceAfterAnchor(ours, {
      alreadyPresent: /import\s*\{\s*NipcatBotFocusRow\s*\}\s*from\s*'\.\/NipcatBotFocusRow'/u,
      anchor:
        /^import\s*\{\s*BotAccountGroup,\s*BotComputerGroup\s*\}\s*from\s*'\.\/BotSettingsGroups'[ \t]*$/mu,
      insertion: "\nimport { NipcatBotFocusRow } from './NipcatBotFocusRow'"
    })
    if (!importStep.ok) {
      return importStep
    }
    return insertOnceAfterAnchor(importStep.content, {
      alreadyPresent: /<NipcatBotFocusRow\b/u,
      anchor:
        /onChange=\{\(\) =>\s*\r?\n[ \t]*updateSettings\(\{ botFollowUps: botQueueFollowUps\(settings\) \? 'steer' : 'queue' \}\)\s*\r?\n[ \t]*\}\s*\r?\n[ \t]*\/>\s*\r?\n[ \t]*\) : null\}/u,
      insertion:
        '\n        {enabled ? (\n          <NipcatBotFocusRow settings={settings} updateSettings={updateSettings} />\n        ) : null}'
    })
  },

  'src/main/bots/bot-turn-ended.ts': (ours) => {
    if (ours.includes('./nipcat-bot-active-work') || ours.includes('readNipcatActiveWork')) {
      return { ok: false, reason: 'already-mounted-or-duplicate' }
    }
    const importAnchor =
      /^import \{ noteBotGroupMemberReply \} from '\.\/bot-group-latest'[ \t]*$/mu
    const hooksAnchor =
      /^export function botSessionHooks\(runtime: OrcaRuntimeService\): BotSessionHooks \{\r?\n[ \t]*const bots = createBotLookupIndex\(\(\) => runtime\.bots\.list\(\)\)\r?\n[ \t]*const routeIdleItem = createBotIdleItemChatRouter\(\)\r?\n[ \t]*const notes = createBotTurnNotes\(\{/mu
    const activeWorkAnchor =
      /[ \t]*activeWork:\s*\(botId,\s*scope,\s*turn\)\s*=>\s*\r?\n[ \t]*import\('\.\/bot-active-work-read'\)\.then\(\(\{\s*readBotActiveWork\s*\}\)\s*=>\s*\r?\n[ \t]*readBotActiveWork\(runtime,\s*botId,\s*scope,\s*turn\)\s*\r?\n[ \t]*\),/u

    if (
      countMatches(ours, importAnchor) !== 1 ||
      countMatches(ours, hooksAnchor) !== 1 ||
      countMatches(ours, activeWorkAnchor) !== 1
    ) {
      return { ok: false, reason: 'missing-unique-turn-ended-anchors' }
    }

    let next = ours.replace(
      importAnchor,
      (match) =>
        `${match}\nimport {\n  currentNipcatBotFocusSnapshot,\n  getRuntimeNipcatBotFocusPolicy\n} from './nipcat-bot-focus-policy'`
    )
    next = next.replace(hooksAnchor, (match) =>
      match.replace(
        'const notes = createBotTurnNotes({',
        [
          'const focusPolicy = getRuntimeNipcatBotFocusPolicy(',
          '    runtime,',
          '    () => {',
          '      try {',
          '        return runtime.requireStore?.()?.getSettings?.()',
          '      } catch {',
          '        return undefined',
          '      }',
          '    },',
          '    (listener) => {',
          '      try {',
          '        return runtime.requireStore?.()?.onSettingsChanged?.(listener)',
          '      } catch {',
          '        return undefined',
          '      }',
          '    }',
          '  )',
          '  const notes = createBotTurnNotes({',
          '    focusPolicy,'
        ].join('\n')
      )
    )
    next = next.replace(
      activeWorkAnchor,
      [
        '    activeWork: (botId, scope, turn, sessionId) =>',
        "      import('./nipcat-bot-active-work').then(({ readNipcatActiveWork }) =>",
        '        readNipcatActiveWork(',
        '          runtime,',
        '          botId,',
        '          scope,',
        '          turn,',
        '          sessionId,',
        '          currentNipcatBotFocusSnapshot() ?? focusPolicy.snapshot()',
        '        )',
        '      ),'
      ].join('\n')
    )
    return { ok: true, content: next }
  }
})
