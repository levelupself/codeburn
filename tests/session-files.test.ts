import { describe, it, expect, beforeAll } from 'vitest'
import { mkdirSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

import { collectJsonlFiles } from '../src/session-files.js'

// The one traversal the parser and optimize both use to find a Claude project's transcripts.

// This file's synthetic home (tests/setup/isolated-home.ts), removed after the file.
const dir = join(homedir(), 'project')

function touch(...parts: string[]): void {
  mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true })
  writeFileSync(join(dir, ...parts), '{}\n')
}

beforeAll(() => {
  touch('b.jsonl')
  touch('a.jsonl')
  touch('notes.txt')
  touch('s1', 'subagents', 'x.jsonl')
  touch('s1', 'subagents', 'readme.md')
  touch('s1', 'other.jsonl')
  touch('s0', 'subagents', 'w.jsonl')
  touch('s0', 'subagents', 'deep', 'y.jsonl')
  mkdirSync(join(dir, 's2'), { recursive: true })
})

describe('collectJsonlFiles', () => {
  it('lists top-level transcripts, then each entry\'s subagent transcripts, in directory order', async () => {
    expect(await collectJsonlFiles(dir)).toEqual([
      join(dir, 'a.jsonl'),
      join(dir, 'b.jsonl'),
      join(dir, 's0', 'subagents', 'w.jsonl'),
      join(dir, 's1', 'subagents', 'x.jsonl'),
    ])
  })

  it('returns nothing for a missing directory', async () => {
    expect(await collectJsonlFiles(join(dir, 'missing'))).toEqual([])
  })
})
