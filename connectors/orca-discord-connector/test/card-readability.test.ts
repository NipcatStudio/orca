import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ButtonStyle, ComponentType as CT, MessageFlags } from 'discord.js'
import { askV2, askView, budget, cleanContext, defaultForm } from '../src/buttons.ts'
import { embedSize } from '../src/card-format.ts'
import { record } from '../src/messages.ts'
import {
  harness as classicHarness,
  interaction,
  item as classicItem,
  type Embed,
  type MenuOption,
  type Row
} from './cards-fixture.ts'
import { assertV2, click, harness as v2Harness, item as v2Item, OWNER } from './cards-v2-fixture.ts'

const LONG_CONTEXT = [
  '并行只读联合脑暴已完成（未改动任何源码仓/工作树），完整技术报告见：',
  '- 架构与认知设计：`reports/architecture.md`',
  '- 工程与安全协议：`reports/engineering.md`',
  '',
  '### 两强共识（已收敛）',
  '1. 源码与凭据全部保留在主机，工作台统一管理远程连接。',
  '2. 盲审阶段严禁读取作者辩解，锁死证据后再做三角对账。',
  '',
  '### 3 项取舍请拍板（为什么 vs 会放弃什么）',
  '1. 远程连接：HTTPS + 配对登录 + SSH 转发双兼容（推荐） vs 纯 SSH 端口转发。',
  '2. 默认引擎：双模打通（推荐） vs 纯原生子线程。',
  '3. 推进方式：新建独立施工专线（推荐） vs 原地推进。'
].join('\n')

const REAL_THREE_QUESTIONS = [
  {
    prompt: '远程连接工作台后端，按哪种网络与鉴权方式落地？',
    recommended: 0,
    options: [
      { label: 'Tailscale HTTPS 直连（短期配对登录） + SSH 转发双兼容' },
      { label: '仅走 SSH 本地端口转发（不开 Tailscale Serve）' }
    ]
  },
  {
    prompt: '发起审查后，底层默认用哪套引擎执行？',
    recommended: 0,
    options: [
      { label: '双模打通，日常默认调主机多路并行 + 保留便携模式' },
      { label: '全部切原生子线程编排' }
    ]
  },
  {
    prompt: '后续推进方式与过程记录配合，选哪一档？',
    recommended: 0,
    options: [
      { label: '新建独立施工专线 + 批准封板附客观过程记录（仅用于走读对账）' },
      { label: '新建独立施工专线，暂不改动作者线（先靠 Git 演化反推走读）' },
      { label: '不建新专线，直接在当前工作线原地推进' }
    ]
  }
]

const ORCA_PLAIN_TEXT = [
  LONG_CONTEXT,
  ...REAL_THREE_QUESTIONS.map(
    (q, i) => `${i + 1}. ${q.prompt}\n${q.options.map((o) => `   - ${o.label}`).join('\n')}`
  )
].join('\n\n')

test('long multi-question Needs-you uses V2 compact toggle buttons without repeating option text and submits exact picks', async (t) => {
  const { sent, sync, account, comments } = await v2Harness(t, {
    text: ORCA_PLAIN_TEXT,
    context: LONG_CONTEXT,
    questions: REAL_THREE_QUESTIONS
  })
  const realItem = { ...v2Item, title: '远程审码工作台方案拍板' }
  await sync(realItem)
  await sync(realItem)
  assert.equal(sent.length, 2, 'background + card sent once across duplicate syncs')

  const bg = sent[0] as { content: string; flags: number }
  assert.equal(bg.flags, MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications)
  assert.ok(bg.content.includes('两强共识（已收敛）'))
  assert.ok(bg.content.includes('3 项取舍请拍板'))

  const card = sent[1]
  assertV2(card)
  assert.equal(card.components[0]?.content, `<@${OWNER}> 需要你拍板 · 共 3 题`)
  const inner = card.components[1]!.components!
  assert.equal(inner[0]?.content, '### 远程审码工作台方案拍板\n-# 背景见上条 · 也可以直接回复本帖')
  assert.ok(!String(inner[0]?.content).includes('并行只读联合脑暴'))
  assert.deepEqual(
    inner.map((node) => node.type),
    [10, 14, 10, 1, 14, 10, 1, 14, 10, 1, 14, 1]
  )
  assert.ok(String(inner[2]?.content).startsWith('**Q1 · 远程连接工作台后端'))
  assert.ok(String(inner[2]?.content).includes('**A.** Tailscale HTTPS 直连'))
  assert.ok(String(inner[2]?.content).includes('· `推荐`'))
  assert.ok(String(inner[2]?.content).includes('\n**B.** 仅走 SSH 本地端口转发'))
  assert.ok(!String(inner[2]?.content).includes('\n\n**B.**'))

  // Each question row uses compact toggle buttons that never repeat option body text.
  const q1Buttons = inner[3]!.components!
  const q3Buttons = inner[9]!.components!
  assert.deepEqual(
    q1Buttons.map((b) => [b.type, b.label, b.style]),
    [
      [CT.Button, '✓ A（推荐）', ButtonStyle.Primary],
      [CT.Button, 'B', ButtonStyle.Secondary]
    ]
  )
  assert.deepEqual(
    q3Buttons.map((b) => [b.label, b.style]),
    [
      ['✓ A（推荐）', ButtonStyle.Primary],
      ['B', ButtonStyle.Secondary],
      ['C', ButtonStyle.Secondary]
    ]
  )
  for (const btn of [...q1Buttons, ...q3Buttons]) {
    assert.ok(String(btn.custom_id).length <= 100)
    assert.ok(!String(btn.label).includes('Tailscale'))
    assert.ok(!String(btn.label).includes('新建独立施工专线'))
  }
  assert.ok(budget(card.components).count <= 40)
  assert.ok(budget(card.components).chars <= 4000)

  const messageId = account.api.state.sent(
    `ask:${JSON.stringify(['account:thread-1', { uid: 'u', question: '1' }])}`
  )!
  // Toggle Q3 from A -> C in place, verify button highlight flips and submit label becomes 确认提交.
  const pickQ3C = click(q3Buttons[2]!.custom_id!, messageId, true)
  await account.click(pickQ3C.body as never)
  const updated = pickQ3C.updates[0]
  assertV2(updated)
  const nextInner = updated.components[1]!.components!
  assert.deepEqual(
    nextInner[9]!.components!.map((b) => [b.label, b.style]),
    [
      ['A（推荐）', ButtonStyle.Secondary],
      ['B', ButtonStyle.Secondary],
      ['✓ C', ButtonStyle.Primary]
    ]
  )
  const submitBtn = nextInner[11]!.components![0]!
  assert.equal(submitBtn.label, '确认提交')

  const sub = click(submitBtn.custom_id!, messageId, true)
  await account.click(sub.body as never)
  assert.equal(comments.length, 1)
  assert.equal(
    comments[0]?.text,
    [
      '远程连接工作台后端，按哪种网络与鉴权方式落地？ → Tailscale HTTPS 直连（短期配对登录） + SSH 转发双兼容',
      '发起审查后，底层默认用哪套引擎执行？ → 双模打通，日常默认调主机多路并行 + 保留便携模式',
      '后续推进方式与过程记录配合，选哪一档？ → 不建新专线，直接在当前工作线原地推进'
    ].join('\n')
  )
})

test('V2 multi-select toggle buttons support adding, removing even recommended defaults, and disabling submit when empty', async (t) => {
  const { sent, ask, account, comments } = await v2Harness(t, {
    questions: [
      {
        prompt: '启用哪些校验？',
        multi: true,
        recommended: 0,
        options: [{ label: '联机弱校验' }, { label: '资产配对' }, { label: '回归门禁' }]
      }
    ]
  })
  const { message, id } = await ask()
  const initial = sent[0]
  assertV2(initial)
  const row0 = initial.components[1]!.components![3]!.components!
  assert.deepEqual(
    row0.map((b) => [b.label, b.style]),
    [
      ['✓ A（推荐）', ButtonStyle.Primary],
      ['B', ButtonStyle.Secondary],
      ['C', ButtonStyle.Secondary]
    ]
  )

  // Add option C -> A + C checked.
  const addC = click(`orca:opt:${id}:0:2`, message, true)
  await account.click(addC.body as never)
  const afterAdd = addC.updates[0]
  assertV2(afterAdd)
  assert.deepEqual(
    afterAdd.components[1]!.components![3]!.components!.map((b) => [b.label, b.style]),
    [
      ['✓ A（推荐）', ButtonStyle.Primary],
      ['B', ButtonStyle.Secondary],
      ['✓ C', ButtonStyle.Primary]
    ]
  )

  // Uncheck recommended A -> only C remains; uncheck C -> empty disables submit.
  const dropA = click(`orca:opt:${id}:0:0`, message, true)
  await account.click(dropA.body as never)
  const dropC = click(`orca:opt:${id}:0:2`, message, true)
  await account.click(dropC.body as never)
  const afterEmpty = dropC.updates[0]
  assertV2(afterEmpty)
  assert.deepEqual(
    afterEmpty.components[1]!.components![3]!.components!.map((b) => [b.label, b.style]),
    [
      ['A（推荐）', ButtonStyle.Secondary],
      ['B', ButtonStyle.Secondary],
      ['C', ButtonStyle.Secondary]
    ]
  )
  const submitWhenEmpty = record(afterEmpty.components[1]!.components![5]!.components![0])
  assert.equal(submitWhenEmpty.disabled, true)

  // Re-pick B and submit exact original label.
  const pickB = click(`orca:opt:${id}:0:1`, message, true)
  await account.click(pickB.body as never)
  const submit = click(`orca:sub:${id}`, message, true)
  await account.click(submit.body as never)
  assert.equal(comments[0]?.text, '资产配对')
})

test('long multi-question Classic fallback uses per-question embeds and short Q-tagged selects without repeating option text', async (t) => {
  const { sent, sync } = await classicHarness(t, {
    text: ORCA_PLAIN_TEXT,
    context: LONG_CONTEXT,
    questions: REAL_THREE_QUESTIONS
  })
  await sync({
    ...classicItem,
    title: '远程审码工作台方案拍板',
    lastEventId: 1,
    status: 'needs_you',
    questionEvent: 1
  })
  assert.equal(sent.length, 2)
  const bg = sent[0] as { content: string; flags: number }
  assert.ok(bg.content.includes('3 项取舍请拍板'))
  const card = sent[1] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(card.content, `<@${OWNER}> 需要你拍板（共 3 题）：远程审码工作台方案拍板`)
  assert.equal(card.embeds.length, 3)
  assert.deepEqual(
    card.embeds.map((e) => e.title),
    [
      'Q1 · 远程连接工作台后端，按哪种网络与鉴权方式落地？',
      'Q2 · 发起审查后，底层默认用哪套引擎执行？',
      'Q3 · 后续推进方式与过程记录配合，选哪一档？'
    ]
  )
  assert.equal(card.embeds[0]?.footer, undefined)
  assert.equal(card.embeds[1]?.footer, undefined)
  assert.equal(card.embeds[2]?.footer?.text, '背景见上条 · 也可以直接回复本帖')
  assert.ok(card.embeds.reduce((sum, e) => sum + embedSize(e as never), 0) <= 6000)

  const menu0 = card.components[0]!.toJSON().components[0] as {
    placeholder: string
    options: MenuOption[]
  }
  const menu2 = card.components[2]!.toJSON().components[0] as {
    placeholder: string
    options: MenuOption[]
  }
  assert.equal(menu0.placeholder, 'Q1 · 请选择 A / B')
  assert.deepEqual(
    menu0.options.map((o) => [o.label, o.description, o.default === true]),
    [
      ['Q1 · A（推荐）', undefined, true],
      ['Q1 · B', undefined, false]
    ]
  )
  assert.equal(menu2.placeholder, 'Q3 · 请选择 A / B / C')
  assert.deepEqual(
    menu2.options.map((o) => [o.label, o.description, o.default === true]),
    [
      ['Q3 · A（推荐）', undefined, true],
      ['Q3 · B', undefined, false],
      ['Q3 · C', undefined, false]
    ]
  )
})

test('2-question, 5-question and 40-component overflow downgrade stay strictly within Discord limits', async (t) => {
  const five = Array.from({ length: 5 }, (_, i) => ({
    prompt: `第 ${i + 1} 项取舍如何落地？`,
    recommended: 0,
    options: [
      { label: `方案 ${i + 1}-甲`, detail: '默认推进路径' },
      { label: `方案 ${i + 1}-乙`, detail: '保守兜底路径' }
    ]
  }))
  const two = five.slice(0, 2)
  const v2Two = await v2Harness(t, { questions: two })
  await v2Two.ask()
  assertV2(v2Two.sent[0])
  assert.equal(v2Two.sent[0].components[0]?.content, `<@${OWNER}> 需要你拍板 · 共 2 题`)

  const v2Five = await v2Harness(t, { questions: five })
  await v2Five.ask()
  const card5 = v2Five.sent[0]
  assertV2(card5)
  assert.ok(budget(card5.components).count <= 40)
  assert.ok(budget(card5.components).chars <= 4000)
  const allText = card5.components[1]!.components!.filter((n) => n.type === CT.TextDisplay)
    .map((n) => n.content ?? '')
    .join('\n')
  assert.ok(allText.includes('Q5 · 第 5 项取舍如何落地？'))
  assert.ok(allText.includes('请直接回复本帖回答此题'))

  // 5 questions x 5 options + open question would be 42 components as buttons -> downgrades widest row to select.
  const dense = Array.from({ length: 5 }, (_, i) => ({
    prompt: `密集题 ${i + 1}`,
    options: Array.from({ length: 5 }, (_, j) => ({
      label: `项${i}-${j}`,
      ...(j === 0 ? { recommended: true } : {})
    }))
  }))
  const v2Dense = askV2({
    mention: `<@${OWNER}>`,
    prompt: '密集拍板',
    context: '',
    card: { groupId: 'dense-group', questions: dense },
    form: defaultForm(dense),
    choices: [],
    open: ['补充说明']
  })
  assert.ok(v2Dense)
  assert.ok(budget(v2Dense.components).count <= 40)
  const rows = (
    (v2Dense.components[1]?.components ?? []) as { type: number; components?: { type: number }[] }[]
  ).filter((n) => n.type === CT.ActionRow)
  assert.ok(rows.some((r) => r.components?.[0]?.type === CT.StringSelect))
  assert.ok(rows.some((r) => r.components?.[0]?.type === CT.Button))

  const classicView = askView({
    mention: `<@${OWNER}>`,
    prompt: '五题拍板',
    context: '',
    questions: five,
    choices: [],
    form: true
  })
  assert.equal(classicView.embeds.length, 5)
  assert.equal(classicView.embeds[4]?.title, 'Q5 · 第 5 项取舍如何落地？')
  assert.equal(classicView.embeds[4]?.footer?.text, '前 4 题可在下方选择，其余请直接回复本帖')
  assert.ok(classicView.embeds.reduce((sum, e) => sum + embedSize(e), 0) <= 6000)
})

test('long option labels stay untruncated in card body while compact select submits exact original label', async (t) => {
  const longLabel = `新建独立施工专线（remote-review-workbench）并完整保留${'长说明'.repeat(28)}尾段验收锚点`
  assert.ok(longLabel.length > 100)

  const { sent, ask, account, comments } = await classicHarness(t, {
    text: '长选项测试',
    questions: [
      {
        prompt: '第一题',
        options: [{ label: longLabel, recommended: true }, { label: '保守方案' }]
      },
      { prompt: '第二题', options: [{ label: '确认', recommended: true }, { label: '暂缓' }] }
    ]
  })
  const { message, id } = await ask()
  const card = sent[0] as { embeds: Embed[]; components: Row[] }
  assert.ok(card.embeds[0]?.description?.includes(longLabel))
  const firstMenu = card.components[0]!.toJSON().components[0] as { options: MenuOption[] }
  assert.equal(firstMenu.options[0]!.label, 'Q1 · A（推荐）')
  assert.equal(firstMenu.options[0]!.description, undefined)
  const submit = interaction({ customId: `orca:rec:${id}`, messageId: message })
  await account.click(submit.body as never)
  assert.equal(comments[0]?.text, `第一题 → ${longLabel}\n第二题 → 确认`)
})

test('cleanContext returns empty string when raw text contains only question blocks', () => {
  const onlyQuestions = '1. 第一题？\n   - 选项 A\n   - 选项 B\n\n2. 第二题？\n   - 选项 C'
  assert.equal(
    cleanContext(onlyQuestions, [
      { prompt: '第一题？', options: [{ label: '选项 A' }, { label: '选项 B' }] },
      { prompt: '第二题？', options: [{ label: '选项 C' }] }
    ]),
    ''
  )
})
