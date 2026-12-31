import { homedir } from 'node:os'
import { expect, it } from 'vitest'

import { parseAllSessions } from '../../../src/parser.js'
import { getAllProviders } from '../../../src/providers/index.js'
import { createTestHome, hostHome, runCli } from '../../helpers/test-home.js'

const everything = { start: new Date(0), end: new Date(Date.now() + 86_400_000) }

it('treats the sentinel as the host home and moves the process off it', () => {
  expect(hostHome()).toBe(process.env['CODEBURN_SENTINEL_HOME'])
  expect(homedir()).not.toBe(hostHome())
})

it('finds no sentinel data through in-process discovery', async () => {
  for (const provider of await getAllProviders()) {
    expect(await provider.discoverSessions(), provider.name).toEqual([])
  }
  expect(await parseAllSessions(everything)).toEqual([])
})

it('finds no sentinel data through a CLI child', async () => {
  const result = runCli(await createTestHome(), ['report', '--format', 'json', '--period', 'all'])
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout).overview.calls).toBe(0)
}, 30_000)
