// ORCA_BACKGROUND_LAUNCH=1 node config/scripts/runtime-verification/bots/check-bot-panel-history.mjs [--out dir]
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { ensureFixtureServer } from '../../component-fixtures/fixture-server-client.mjs'

const outIndex = process.argv.indexOf('--out')
const out = path.resolve(outIndex === -1 ? '.cache/bot-panel-history' : process.argv[outIndex + 1])
await mkdir(out, { recursive: true })
const { url } = await ensureFixtureServer()
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.ORCA_FIXTURES_BROWSER
})
try {
  const page = await browser.newPage({
    viewport: { width: 900, height: 780 },
    deviceScaleFactor: 2,
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') {
      errors.push(message.text())
    }
  })
  const panel = page.locator('[data-orca-history-surface="bot-panel"]')
  const text = (label) => panel.getByText(label, { exact: true }).first()
  const session = (name) =>
    page.locator('[data-app-page-column]').getByRole('button', { name, exact: true }).click()
  const left = () => page.evaluate(() => window.panelFixture.left())
  const availability = () => page.evaluate(() => window.availability.botPanel)
  const entry = () => page.evaluate(() => window.panelFixture.current())
  const check = async (expected) => {
    await expect
      .poll(async () => {
        const current = await entry()
        if (current?.settings) {
          return current.settings.page ?? 'settings'
        }
        if (current?.rowKey) {
          return 'detail'
        }
        return current?.itemUid ?? current?.tab
      })
      .toBe(expected)
    if (expected === 'uid-11') {
      await expect(text('release summary')).toBeVisible()
    }
    if (expected === 'uid-12') {
      await expect(text('Release summary')).toBeVisible()
    }
    if (expected === 'bot-activity') {
      await expect(panel.locator('[data-bot-panel-gear]')).toBeVisible()
    }
    if (expected === 'bot-connectors') {
      await expect(text('Acme')).toBeVisible()
    }
    if (expected === 'detail') {
      await expect(text('How to ask')).toBeVisible()
    }
    if (expected === 'permissions') {
      await expect(text('Ask for approval')).toBeVisible()
    }
    if (expected === 'settings') {
      await expect(text('Permissions')).toBeVisible()
    }
    console.log('Verified', expected)
  }
  const mouse = async (direction) => {
    await panel.evaluate(
      (el, button) => {
        for (const type of ['mousedown', 'mouseup', 'auxclick']) {
          const event = new MouseEvent(type, { button, bubbles: true, cancelable: true })
          el.dispatchEvent(event)
          if (!event.defaultPrevented) {
            throw new Error('Unclaimed panel side button')
          }
        }
      },
      direction === 'back' ? 3 : 4
    )
  }
  const key = async (direction) => {
    assert.ok(await panel.evaluate((el) => el.contains(document.activeElement)))
    await page.keyboard.press(direction === 'back' ? 'Meta+Alt+ArrowLeft' : 'Meta+Alt+ArrowRight')
  }
  const emit = (name, value) =>
    page.evaluate(([type, detail]) => window.panelFixture.emit(type, detail), [name, value])
  const progress = (direction) =>
    emit('progress', { direction, progress: 1.12, surface: 'bot-panel', browserPageId: null })
  const swipe = async (direction) => {
    await progress(direction)
    await emit('progress', null)
    await emit('commit', direction)
  }
  const shot = async (name, height, split = false) => {
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(5, 5)
    const box = await panel.boundingBox()
    const x = split ? (await page.locator('[data-app-page-column]').boundingBox()).x : box.x
    await page.screenshot({
      clip: { x, y: box.y, width: box.width + box.x - x, height },
      path: path.join(out, `${name}.png`),
      animations: 'disabled'
    })
  }
  await page.goto(`${url}/fixtures.html?id=bots/BotPanelHistory:split&theme=light`)
  await text('Review the launch notes').waitFor({ timeout: 60000 })
  const initial = await left()
  await check('bot-activity')
  await shot('01-home', 330)
  await text('Review the launch notes').click()
  await check('uid-11')
  const backButton = panel.getByRole('button', { name: 'Home', exact: true }).last()
  for (const chord of ['Escape', 'Meta+BracketLeft']) {
    await backButton.focus()
    await page.keyboard.press(chord)
    await check('bot-activity')
    assert.deepEqual(await availability(), { back: false, forward: true })
    await mouse('forward')
    await check('uid-11')
  }
  await shot('02-item', 354)
  await text('Chats').click()
  await check('bot-chats')
  await text('Connectors').click()
  await check('bot-connectors')
  await text('Acme').click()
  await check('detail')
  await text('Home').click()
  await check('uid-11')
  await backButton.click()
  await check('bot-activity')
  await panel.locator('[data-bot-panel-gear]').click()
  await check('settings')
  await text('Permissions').click()
  await check('permissions')
  await key('back')
  await check('settings')
  await key('back')
  await check('bot-activity')
  await mouse('back')
  await check('uid-11')
  await mouse('back')
  await check('detail')
  await session('Birch')
  await check('bot-activity')
  assert.deepEqual(await availability(), { back: false, forward: false })
  await text('Chats').click()
  await check('bot-chats')
  await session('Atlas')
  await check('detail')
  for (const destination of ['Workspace', 'Toggle panel']) {
    await session(destination)
    await expect(panel).toHaveCount(0)
    await session(destination === 'Workspace' ? 'Atlas' : destination)
    await check('detail')
  }
  await session('Birch')
  await check('bot-chats')
  await mouse('back')
  await check('bot-activity')
  await session('Atlas')
  await check('detail')
  await swipe('back')
  await check('bot-connectors')
  await swipe('back')
  await check('bot-chats')
  await swipe('back')
  await check('uid-11')
  await progress('back')
  const arrow = page
    .locator('div.fixed[aria-hidden=true]')
    .filter({ has: page.locator('svg.lucide-arrow-left') })
  await expect(arrow).toBeVisible()
  assert.deepEqual(await arrow.boundingBox(), await panel.boundingBox())
  await shot('03-edge', 425, true)
  await swipe('back')
  await check('bot-activity')
  await expect(arrow).toHaveCount(0)
  await panel.focus()
  await mouse('back')
  await key('back')
  await swipe('back')
  await check('bot-activity')
  await expect(arrow).toHaveCount(0)
  assert.deepEqual(await left(), initial)
  await page.evaluate(() => window.panelFixture.leftView('settings'))
  await key('forward')
  await check('uid-11')
  await page.evaluate(() => window.panelFixture.leftView('terminal'))
  await panel.focus()
  await key('forward')
  await check('bot-chats')
  await mouse('forward')
  await check('bot-connectors')
  await mouse('forward')
  await check('detail')
  for (const expected of ['uid-11', 'bot-activity', 'settings', 'permissions']) {
    await swipe('forward')
    await check(expected)
  }
  await shot('04-settings', 348)
  await swipe('forward')
  await mouse('forward')
  await panel.focus()
  await key('forward')
  await check('permissions')
  await text('People').click()
  await check('bot-people')
  await text('Files').click()
  await check('explorer')
  await page.evaluate(() => window.panelFixture.root('src'))
  await expect.poll(async () => (await entry()).root).toBe('src')
  await mouse('back')
  await expect.poll(async () => (await entry()).root).toBe(undefined)
  await mouse('back')
  await check('bot-people')
  await mouse('forward')
  await check('explorer')
  await mouse('forward')
  await expect.poll(async () => (await entry()).root).toBe('src')
  assert.deepEqual(await left(), initial)
  await page.evaluate(() => window.panelFixture.open())
  await check('uid-11')
  const external = await left()
  await text('release summary').click()
  await check('uid-12')
  await mouse('back')
  await check('uid-11')
  await page.evaluate(() => window.panelFixture.removeLinked())
  await mouse('forward')
  await check('bot-activity')
  await mouse('back')
  await check('uid-11')
  assert.deepEqual(await left(), external)
  assert.deepEqual(errors, [])
  console.log('Panel and session histories stayed independent. Screenshots saved to', out)
} finally {
  await browser.close()
}
