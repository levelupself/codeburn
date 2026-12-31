import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { isMap, isScalar, isSeq, parseDocument, type Node } from 'yaml'

// CI tooling outside the npm lockfile must change only through a reviewable diff: actions are
// pinned to full commit SHAs with the release they came from, pip installs pin exact versions,
// and every job's token permissions are stated rather than inherited from the repository default.

const workflowsDir = fileURLToPath(new URL('../.github/workflows/', import.meta.url))

type Step = { workflow: string; job: string; uses?: string; usesComment?: string; run?: string }
type Workflow = { name: string; permissions: unknown; jobs: Record<string, { permissions?: unknown }>; steps: Step[] }

function child(node: unknown, key: string): Node | undefined {
  return isMap(node) ? (node.get(key, true) as Node | undefined) : undefined
}

function loadWorkflows(): Workflow[] {
  return readdirSync(workflowsDir)
    .filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
    .map(name => {
      const doc = parseDocument(readFileSync(join(workflowsDir, name), 'utf8'))
      expect(doc.errors, name).toEqual([])
      const data = doc.toJS() as { permissions?: unknown; jobs: Workflow['jobs'] }
      const steps: Step[] = []
      const jobs = child(doc.contents, 'jobs')
      for (const job of Object.keys(data.jobs)) {
        const stepSeq = child(child(jobs, job), 'steps')
        for (const step of isSeq(stepSeq) ? stepSeq.items : []) {
          const uses = child(step, 'uses')
          const run = child(step, 'run')
          steps.push({
            workflow: name,
            job,
            uses: isScalar(uses) ? String(uses.value) : undefined,
            usesComment: isScalar(uses) ? uses.comment?.trim() : undefined,
            run: isScalar(run) ? String(run.value) : undefined,
          })
        }
      }
      return { name, permissions: data.permissions, jobs: data.jobs, steps }
    })
}

const workflows = loadWorkflows()
const steps = workflows.flatMap(w => w.steps)

describe('CI workflow tooling', () => {
  it('pins every action to a full commit SHA annotated with its release', () => {
    const actions = steps.filter(step => step.uses !== undefined)
    expect(actions.length).toBeGreaterThan(0)
    const unpinned = actions.filter(step => !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(step.uses!) || !step.usesComment)
    expect(unpinned.map(step => `${step.workflow} ${step.job}: ${step.uses} #${step.usesComment ?? ''}`)).toEqual([])
  })

  it('pins every pip-installed package to an exact version', () => {
    const installs = steps.flatMap(step => (step.run ?? '').split('\n')
      .map(line => line.trim())
      .filter(line => /^pip3?\s+install\b/.test(line))
      .map(line => ({ step, packages: line.split(/\s+/).slice(2).filter(arg => !arg.startsWith('-')) })))
    expect(installs.map(i => i.step.job)).toContain('semgrep')
    const unpinned = installs.filter(({ packages }) =>
      packages.length === 0 || packages.some(pkg => !/^[A-Za-z0-9._-]+==\d[\w.]*$/.test(pkg)))
    expect(unpinned.map(({ step, packages }) => `${step.workflow} ${step.job}: ${packages.join(' ')}`)).toEqual([])
  })

  it('gives every job explicit, minimal token permissions', () => {
    const effective = Object.fromEntries(workflows.flatMap(w =>
      Object.entries(w.jobs).map(([job, def]) => [`${w.name} ${job}`, def.permissions ?? w.permissions ?? 'repository default'])))
    expect(effective).toEqual({
      'block-claude-coauthor.yml check': { contents: 'read' },
      'ci.yml product': { contents: 'read' },
      'ci.yml semgrep': { contents: 'read' },
      'firstlook.yml assess': { 'pull-requests': 'write', contents: 'read' },
      'release-menubar.yml build': { contents: 'write' },
    })
    // A job added later inherits nothing broader than the workflow's stated default.
    expect(workflows.filter(w => w.permissions === undefined).map(w => w.name)).toEqual([])
  })
})
