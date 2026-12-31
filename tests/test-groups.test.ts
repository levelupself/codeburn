import { readdirSync } from 'node:fs'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createVitest } from 'vitest/node'

const root = fileURLToPath(new URL('../', import.meta.url))

const allTestFiles = (readdirSync(`${root}tests`, { recursive: true }) as string[])
  .filter(name => name.endsWith('.test.ts'))
  .map(name => `tests/${name}`)
  .sort()

// Resolves the groups through Vitest itself, so this checks the files each project would run.
async function filesByProject(): Promise<Map<string, string[]>> {
  const vitest = await createVitest('test', { root, watch: false, run: true })
  try {
    const groups = new Map<string, string[]>()
    for (const spec of await vitest.globTestSpecifications()) {
      const files = groups.get(spec.project.name) ?? []
      files.push(relative(root, spec.moduleId))
      groups.set(spec.project.name, files)
    }
    for (const files of groups.values()) files.sort()
    return groups
  } finally {
    await vitest.close()
  }
}

it('runs every test file in exactly one of the unit and integration groups', async () => {
  const groups = await filesByProject()
  expect([...groups.keys()].sort()).toEqual(['integration', 'unit'])

  const integration = groups.get('integration')!
  const unit = groups.get('unit')!
  expect(integration).toContain('tests/build-offline.test.ts')
  expect(integration).toContain('tests/codex-cache-large.test.ts')
  expect(unit).toContain('tests/fs-utils.test.ts')
  expect(unit).toContain('tests/codex-cache-write.test.ts')
  expect(unit.filter(file => integration.includes(file))).toEqual([])
  expect([...unit, ...integration].sort()).toEqual(allTestFiles)
}, 30_000)
