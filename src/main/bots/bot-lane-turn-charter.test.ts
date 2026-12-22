import { expect, it } from 'vitest'
import {
  botRulesKey,
  botLaunchedTurnRules,
  withBotRulesUpdate
} from './turns/bot-turn-rules-update'
import { laneFixture } from './bot-lane.test-fixture'

it('receipts charter revisions durably across resume and retries an unrecorded update', () => {
  const lane = laneFixture()
  const launch = {
    block: 'Rules',
    name: 'Bot',
    lane,
    delivered: true,
    recorded: null,
    rebuilt: false
  }
  const key = botRulesKey(launch)
  let known = botLaunchedTurnRules(launch)
  const keep = (next: typeof known) => {
    known = next
  }
  expect(withBotRulesUpdate(known, null, null, keep)?.text).toBe('')
  known = botLaunchedTurnRules({ ...launch, delivered: false, recorded: key })
  expect(withBotRulesUpdate(known, key, null, keep)).toBeNull()
  known = { ...known, lane: { ...lane, charterRevision: 2, charter: 'Updated duty.' } }
  const update = withBotRulesUpdate(known, key, null, keep)!
  expect(update.text).toContain('Updated duty.')
  update.given({ instructionsRecorded: false })
  expect(withBotRulesUpdate(known, key, null, keep)?.text).toContain('Updated duty.')
  update.given({ instructionsRecorded: true })
  expect(withBotRulesUpdate(known, known.recorded, null, keep)).toBeNull()
  const restarted = botLaunchedTurnRules({
    ...launch,
    lane: known.lane,
    delivered: false,
    recorded: known.recorded
  })
  expect(withBotRulesUpdate(restarted, known.recorded, null, keep)).toBeNull()
  const worker = botLaunchedTurnRules({ ...launch, lane: undefined, delivered: false })
  expect(withBotRulesUpdate(worker, null, null, keep)?.text).not.toContain('Lane Charter')
})
