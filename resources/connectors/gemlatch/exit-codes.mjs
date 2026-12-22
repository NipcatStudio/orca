// GemLatch's exit codes, as the connector reports them to an agent. The meanings come from
// `gemlatch delegate --help` and src/delegate/mod.rs of GemLatch v0.6.1, not from guesswork.
/** Gemini Web's own Allow/Deny card; a human must answer it, never the agent. */
export const HUMAN_ACTION_ALLOW_CARD =
  'Gemini Web is showing its native Allow/Deny card. Only a human can answer it: tell your user to click Allow or Deny in the Gemini Web tab. Automatic clicking, scripted approval or any other way around the card is forbidden.'

export const HUMAN_ACTION_UNREPORTED =
  'Gemini Web finished the turn but never called report_task_done with the task nonce, so no report matched. Read the last Gemini Web turn yourself, then re-dispatch or accept the work by hand.'

export const GEMLATCH_EXIT_CODES = {
  0: { reason: 'completed', outcome: 'success' },
  1: { reason: 'local_error', outcome: 'failure' },
  2: { reason: 'failed', outcome: 'failure' },
  3: { reason: 'needs_input', outcome: 'blocked' },
  4: { reason: 'needs_human', outcome: 'blocked', humanAction: HUMAN_ACTION_ALLOW_CARD },
  5: { reason: 'timed_out', outcome: 'failure' },
  6: { reason: 'cancelled', outcome: 'failure' },
  7: {
    reason: 'completed_unreported',
    outcome: 'unreported',
    humanAction: HUMAN_ACTION_UNREPORTED
  },
  10: { reason: 'gateway_unreachable', outcome: 'failure' },
  11: { reason: 'workspace_conflict', outcome: 'failure' },
  12: { reason: 'cdp_unavailable', outcome: 'failure' },
  13: { reason: 'gate_mismatch', outcome: 'failure' },
  14: { reason: 'review_rejected', outcome: 'failure' },
  15: { reason: 'rate_limited', outcome: 'retry', retryable: true }
}

/** Codes whose retry_after_sec is worth reading out of stderr or the report. */
export const RETRY_AFTER_CODES = new Set([15])

const RETRY_PATTERNS = [
  /"retry_after_sec"\s*:\s*(\d+)/i,
  /retry[ _-]?after(?:_sec)?\D{0,20}?(\d+)/i
]

/** Gemini Web's remaining wait, in seconds, when GemLatch printed one (exit code 15). */
export function readRetryAfterSec(text) {
  if (typeof text !== 'string' || text === '') {
    return null
  }
  for (const pattern of RETRY_PATTERNS) {
    const match = text.match(pattern)
    if (match) {
      const seconds = Number.parseInt(match[1], 10)
      if (Number.isInteger(seconds) && seconds >= 0) {
        return seconds
      }
    }
  }
  return null
}

/**
 * What an exit code means for the caller. `needs_human` is blocked, not failed: the run stopped at a
 * card the agent is not allowed to answer, and the same task can continue once a human clicks it.
 */
export function describeExitCode(code, { stdout = '', stderr = '' } = {}) {
  const known = GEMLATCH_EXIT_CODES[code]
  const reason = known?.reason ?? 'unknown_exit_code'
  const retryAfterSec = RETRY_AFTER_CODES.has(code)
    ? readRetryAfterSec(`${stdout}\n${stderr}`)
    : null
  return {
    exit_code: code,
    reason,
    outcome: known?.outcome ?? 'failure',
    retryable: known?.retryable === true,
    ...(retryAfterSec === null ? {} : { retry_after_sec: retryAfterSec }),
    ...(known?.humanAction ? { human_action: known.humanAction } : {})
  }
}

/** True when GemLatch stopped for a person instead of finishing or failing on its own. */
export function needsHuman(code) {
  return code === 4
}

export function isSuccess(code) {
  return code === 0
}
