import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, expect, it } from 'vitest'

import { HOME_VARS, PATH_OVERRIDE_VARS, repoRoot } from './helpers/test-home.js'

// A stand-in for a real user's machine: provider data at every default root and behind every
// provider override variable. A nested Vitest run uses it as the host home, so the probes see
// exactly what tests on such a machine would see.
const sentinel = mkdtempSync(join(tmpdir(), 'codeburn-sentinel-host-'))
const output = mkdtempSync(join(tmpdir(), 'codeburn-sentinel-run-'))
afterAll(() => {
  rmSync(sentinel, { recursive: true, force: true })
  rmSync(output, { recursive: true, force: true })
})

function put(path: string, content = 'sentinel\n') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function claudeSession(projectsDir: string) {
  const timestamp = new Date().toISOString()
  put(join(projectsDir, 'sentinel-project', 'sentinel.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: 'sentinel', cwd: '/sentinel/project', timestamp,
    message: { id: 'sentinel', role: 'assistant', model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 1000, output_tokens: 100 } },
  }) + '\n')
}

function codexSession(codexHome: string) {
  const timestamp = new Date().toISOString()
  put(join(codexHome, 'sessions', ...timestamp.slice(0, 10).split('-'), 'rollout-sentinel.jsonl'), [
    { type: 'session_meta', timestamp, payload: { session_id: 'sentinel', originator: 'codex-cli', cwd: '/sentinel/project', model: 'gpt-5' } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 1000, output_tokens: 100 }, total_token_usage: { total_tokens: 1100 },
    } } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n')
}

function plantHostData() {
  const overrides = Object.fromEntries(PATH_OVERRIDE_VARS.map(name => [name, join(sentinel, 'override', name)]))
  for (const root of Object.values(overrides)) put(join(root, '.sentinel-marker'))
  put(join(overrides['FACTORY_DIR']!, 'sessions', 'sentinel.jsonl'))
  put(join(overrides['QWEN_DATA_DIR']!, 'sentinel', 'sentinel.jsonl'))
  put(join(overrides['GOOSE_PATH_ROOT']!, 'data', 'sessions', 'sessions.db'))
  claudeSession(join(sentinel, '.claude', 'projects'))
  claudeSession(join(overrides['CLAUDE_CONFIG_DIR']!, 'projects'))
  for (const appData of [join('.config'), join('Library', 'Application Support'), join('AppData', 'Roaming')]) {
    claudeSession(join(sentinel, appData, 'Claude', 'local-agent-mode-sessions', 'sentinel-desktop', 'projects'))
    put(join(sentinel, appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb'))
    put(join(sentinel, appData, 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent', 'a'.repeat(32), 'sentinel.chat'))
    put(join(sentinel, appData, 'Kiro', 'User', 'workspaceStorage', 'a'.repeat(32), 'workspace.json'))
    for (const extension of ['kilocode.kilo-code', 'rooveterinaryinc.roo-cline']) {
      put(join(sentinel, appData, 'Code', 'User', 'globalStorage', extension, 'tasks', 'sentinel', 'api_conversation_history.json'))
    }
    for (const editor of ['Code', 'Code - Insiders']) {
      put(join(sentinel, appData, editor, 'User', 'workspaceStorage', 'sentinel', 'GitHub.copilot-chat', 'transcripts', 'sentinel.jsonl'))
    }
  }
  codexSession(join(sentinel, '.codex'))
  codexSession(overrides['CODEX_HOME']!)
  for (const marker of [
    '.cursor/projects/sentinel', '.pi/agent/sessions/sentinel.jsonl', '.omp/agent/sessions/sentinel.jsonl',
    '.gemini/tmp/sentinel', '.qwen/projects/sentinel', '.copilot/session-state/sentinel', '.factory/sessions/sentinel',
    '.local/share/opencode/opencode.db', '.local/share/goose/sessions/sessions.db', '.cache/codeburn/sentinel',
    '.config/codeburn/config.json', '.gemini/antigravity/conversations/sentinel.pb',
    '.openclaw/agents/sentinel/sessions/sentinel.jsonl', '.clawdbot/agents/sentinel/sessions/sentinel.jsonl',
    '.moltbot/agents/sentinel/sessions/sentinel.jsonl', '.moldbot/agents/sentinel/sessions/sentinel.jsonl',
    '.vscode-server/data/User/workspaceStorage/sentinel/GitHub.copilot-chat/transcripts/sentinel.jsonl',
    'AppData/Roaming/Block/goose/sessions/sessions.db',
  ]) put(join(sentinel, marker))
  const xdg = { XDG_CONFIG_HOME: '.config', XDG_DATA_HOME: '.local/share', XDG_CACHE_HOME: '.cache', XDG_STATE_HOME: '.local/state' }
  return { overrides, xdg: Object.fromEntries(Object.entries(xdg).map(([name, dir]) => [name, join(sentinel, dir)])) }
}

function sentinelEnv(): NodeJS.ProcessEnv {
  const { overrides, xdg } = plantHostData()
  const env: NodeJS.ProcessEnv = { ...process.env }
  // Start from an unisolated environment, as a developer shell would.
  for (const name of Object.keys(env)) {
    if (name.startsWith('CODEBURN_TEST_') || name.startsWith('VITEST')) delete env[name]
  }
  for (const name of HOME_VARS) delete env[name]
  return { ...env, ...overrides, ...xdg, HOME: sentinel, USERPROFILE: sentinel, NODE_OPTIONS: '', CODEBURN_SENTINEL_HOME: sentinel }
}

interface FileResult { name: string; status: string; message: string; assertionResults: { title: string; status: string }[] }

it('keeps a sentinel host home and its provider overrides out of in-process and CLI tests', () => {
  const report = join(output, 'report.json')
  const run = spawnSync(process.execPath, [
    join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs'), 'run',
    '--config', 'tests/fixtures/isolation/vitest.config.ts', '--reporter=json', `--outputFile=${report}`,
  ], { cwd: repoRoot, env: sentinelEnv(), encoding: 'utf8', timeout: 90_000 })
  expect(run.error).toBeUndefined()
  const files = (JSON.parse(readFileSync(report, 'utf8')) as { testResults: FileResult[] }).testResults
  const file = (name: string) => files.find(result => result.name.endsWith(name))!
  const detail = run.stdout + run.stderr

  // Every probe ran: discovery found nothing and touched nothing under the sentinel.
  const discovery = file('tests/fixtures/isolation/discovery.probe.ts')
  expect(discovery.status, discovery.message + detail).toBe('passed')
  expect(discovery.assertionResults.map(test => test.status)).toEqual(['passed', 'passed', 'passed'])

  // Positive control: swallowed access from the test process, SQLite and a CLI child all fail the file.
  const leak = file('tests/fixtures/isolation/leak.probe.ts')
  expect(leak.assertionResults.map(test => test.status)).toEqual(['passed', 'passed'])
  expect(leak.status).toBe('failed')
  expect(leak.message).toContain('Test isolation: host home accessed')
  expect(leak.message).toContain(join(sentinel, '.claude', 'projects'))
  expect(leak.message).toContain(join(sentinel, '.local', 'share', 'goose', 'sessions', 'sessions.db'))
  expect(leak.message).toContain(join(sentinel, '.codex', 'sessions'))
  expect(run.status).not.toBe(0)
}, 120_000)
