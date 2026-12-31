import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { openDatabase } from '../../../src/sqlite.js'
import { cliEnv, cliNodeArgs, createTestHome, hostHome } from '../../helpers/test-home.js'

// Each leak is swallowed, as provider discovery swallows unreadable paths; only the
// isolation guard can turn it into a failure.
it('swallows host-home reads from the test process', () => {
  try { readdirSync(join(hostHome(), '.claude', 'projects')) } catch {}
  try { openDatabase(join(hostHome(), '.local', 'share', 'goose', 'sessions', 'sessions.db')) } catch {}
})

it('swallows a host-home read from a CLI child', async () => {
  const target = JSON.stringify(join(hostHome(), '.codex', 'sessions'))
  const child = spawnSync(process.execPath, [
    ...cliNodeArgs(), '--eval', `try { require('node:fs').readdirSync(${target}) } catch {}`,
  ], { env: cliEnv(await createTestHome()), encoding: 'utf8', timeout: 30_000 })
  expect(child.status, child.stderr).toBe(0)
}, 30_000)
