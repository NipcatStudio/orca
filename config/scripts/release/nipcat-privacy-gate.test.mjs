import { expect, it } from 'vitest'
import { privateData } from './nipcat-privacy-gate.mjs'

it('blocks private ranges, hostnames, paths, ticket IDs and personal mail in public sources', () => {
  for (const value of [
    [10, 0, 1, 2],
    [172, 16, 0, 1],
    [172, 31, 1, 2],
    [192, 168, 1, 2],
    [100, 64, 1, 2]
  ]) {
    expect(privateData(value.join('.'), 'source')).toBe(true)
  }
  for (const value of [
    ['D:', 'data', 'project'].join('\\'),
    ['C:', 'Users', 'demo'].join('\\\\'),
    ['', 'Users', 'demo'].join('/'),
    ['work', 'mac'].join('-'),
    ['mac', 'mini'].join('-'),
    ['Item', '#999'].join(' '),
    ['sample', 'example.net'].join('@')
  ]) {
    expect(privateData(value, 'source')).toBe(true)
  }
  expect(privateData(['sample', 'example.net'].join('@'), 'source.test.ts')).toBe(true)
})

it('recognizes synthetic test mail and public Git identities without exempting a whole line', () => {
  const mail = ['user', 'example.com'].join('@')
  expect(privateData(mail, 'source.test.ts')).toBe(false)
  expect(privateData(mail, 'source')).toBe(true)
  expect(privateData('93478503+WAIXv@users.noreply.github.com', 'workflow')).toBe(false)
  expect(privateData(`${mail} ${[10, 0, 1, 2].join('.')}`, 'source.test.ts')).toBe(true)
  expect(privateData([172, 32, 1, 2].join('.'), 'source')).toBe(false)
  expect(privateData('electron-updater@6.8.12.patch', 'source.test.ts')).toBe(false)
  expect(privateData('electron-updater@6.8.12.patch', 'source.ts')).toBe(true)
  expect(privateData(`user@${[10, 0, 1, 2].join('.')}.patch`, 'source.test.ts')).toBe(true)
})
