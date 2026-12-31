import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'

// CI tooling outside the npm lockfile must change only through a reviewable diff: actions are
// pinned to full commit SHAs with the release they came from, pip installs pin exact versions,
// and every workflow states its token permissions instead of inheriting the repository default.

const workflowsDir = fileURLToPath(new URL('../.github/workflows/', import.meta.url))
const workflows = readdirSync(workflowsDir)
  .filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))
  .sort()
  .map(name => ({ name, lines: readFileSync(join(workflowsDir, name), 'utf8').split('\n') }))

function matching(pattern: RegExp): string[] {
  return workflows.flatMap(({ name, lines }) =>
    lines.flatMap((line, i) => (pattern.test(line) ? [`${name}:${i + 1}: ${line.trim()}`] : [])))
}

describe('CI workflow tooling', () => {
  it('finds the workflows', () => {
    expect(workflows.map(w => w.name)).toContain('ci.yml')
  })

  it('pins every action to a full commit SHA annotated with its release', () => {
    const uses = matching(/^\s*(?:-\s+)?uses:/)
    expect(uses.length).toBeGreaterThan(0)
    expect(uses.filter(line => !/uses:\s+[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s*\S/.test(line))).toEqual([])
  })

  it('pins every pip-installed package to an exact version', () => {
    const installs = matching(/\bpip3?\s+install\b/)
    expect(installs.length).toBeGreaterThan(0)
    const unpinned = installs.filter(line => {
      const packages = line.replace(/.*\bpip3?\s+install\b/, '').trim().split(/\s+/).filter(arg => !arg.startsWith('-'))
      return packages.length === 0 || packages.some(pkg => !/^[A-Za-z0-9._-]+==[0-9][\w.]*$/.test(pkg))
    })
    expect(unpinned).toEqual([])
  })

  it('declares token permissions at the top level of every workflow', () => {
    expect(workflows.filter(({ lines }) => !lines.some(line => /^permissions:/.test(line))).map(w => w.name)).toEqual([])
  })
})
