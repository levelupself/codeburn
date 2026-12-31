import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Synthetic Claude homes for optimize output tests. Every timestamp derives from `nowMs`, so a
// test that pins the clock to the same instant renders the same report on any day.

const DAY_MS = 24 * 60 * 60 * 1000
const MODEL = 'claude-sonnet-4-5'

export const LEAN_PROJECT = '-work-lean'
export const APP_PROJECT = '-work-app'
export const SVC_PROJECT = '-work-svc'

type Line = Record<string, unknown>
type Usage = { input: number; output: number; cacheRead?: number; cacheWrite?: number }

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function writeJsonl(path: string, lines: Line[]): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
}

function projectDir(home: string, project: string): string {
  return join(home, '.claude', 'projects', project)
}

function userLine(sessionId: string, cwd: string, ts: number, content: string): Line {
  return { type: 'user', sessionId, cwd, timestamp: iso(ts), message: { role: 'user', content } }
}

function inventoryLine(sessionId: string, cwd: string, ts: number, names: string[]): Line {
  return { type: 'attachment', sessionId, cwd, timestamp: iso(ts), attachment: { type: 'deferred_tools_delta', addedNames: names } }
}

function assistantLine(
  sessionId: string,
  cwd: string,
  ts: number,
  id: string,
  version: string,
  tools: Line[],
  usage: Usage,
): Line {
  return {
    type: 'assistant',
    sessionId,
    cwd,
    version,
    timestamp: iso(ts),
    message: {
      id,
      role: 'assistant',
      model: MODEL,
      content: tools,
      usage: {
        input_tokens: usage.input,
        output_tokens: usage.output,
        cache_read_input_tokens: usage.cacheRead ?? 0,
        cache_creation_input_tokens: usage.cacheWrite ?? 0,
      },
    },
  }
}

function tool(id: string, name: string, input: Record<string, unknown>): Line {
  return { type: 'tool_use', id, name, input }
}

function backdate(path: string, ms: number): void {
  const at = new Date(ms)
  utimesSync(path, at, at)
}

/// One small, healthy Claude session with a lean bash cap: optimize finds nothing to fix.
export function writeLeanFixture(home: string, nowMs: number): void {
  const cwd = join(home, 'work', 'lean')
  mkdirSync(cwd, { recursive: true })
  const base = nowMs - 10 * DAY_MS
  writeJsonl(join(projectDir(home, LEAN_PROJECT), 'lean-one.jsonl'), [
    userLine('lean-one', cwd, base, 'tidy the parser'),
    assistantLine('lean-one', cwd, base + 1000, 'lean-msg-1', '2.1.0', [
      tool('lean-r1', 'Read', { file_path: `${cwd}/src/parser.ts` }),
      tool('lean-r2', 'Read', { file_path: `${cwd}/src/lexer.ts` }),
      tool('lean-e1', 'Edit', { file_path: `${cwd}/src/parser.ts` }),
    ], { input: 1200, output: 300 }),
  ])
  writeFileSync(join(home, '.bashrc'), 'export BASH_MAX_OUTPUT_LENGTH=10000\n')
}

const BIG_SERVER_TOOLS = Array.from({ length: 14 }, (_, i) => `mcp__bigsrv__t${String(i + 1).padStart(2, '0')}`)

/// Claude homes and transcripts that trigger every optimize detector at least once, including a
/// subagent transcript and an improving trend, so the rendered report covers each section.
export function writeWasteFixture(home: string, nowMs: number): void {
  const app = join(home, 'work', 'app')
  const svc = join(home, 'work', 'svc')
  const base = nowMs - 21 * DAY_MS
  const recent = nowMs - 6 * 60 * 60 * 1000
  const configTime = nowMs - 30 * DAY_MS

  // A CLAUDE.md that expands past the healthy limit through one @-import.
  mkdirSync(join(app, 'docs'), { recursive: true })
  const claudeMd = Array.from({ length: 230 }, (_, i) => `- rule ${i + 1}`)
  claudeMd.push('@./docs/rules.md')
  writeFileSync(join(app, 'CLAUDE.md'), claudeMd.join('\n') + '\n')
  writeFileSync(join(app, 'docs', 'rules.md'), Array.from({ length: 120 }, (_, i) => `rule detail ${i + 1}`).join('\n') + '\n')

  // The main session: cache-heavy warmups on two versions, junk and duplicate reads, more edits
  // than reads, one invoked MCP tool out of a large inventory, and used agent/skill/command.
  const mainTools: Line[][] = Array.from({ length: 20 }, () => [])
  let junk = 0
  for (let i = 0; i < 40; i++) mainTools[i % 20].push(tool(`junk-${junk++}`, 'Read', { file_path: `${app}/node_modules/pkg${i}/index.js` }))
  for (let i = 0; i < 4; i++) mainTools[i].push(tool(`junk-${junk++}`, 'Read', { file_path: `${app}/dist/chunk${i}.js` }))
  for (let i = 0; i < 9; i++) mainTools[i].push(tool(`dupe-app-${i}`, 'Read', { file_path: `${app}/src/app.ts` }))
  for (let i = 0; i < 5; i++) mainTools[10 + i].push(tool(`dupe-util-${i}`, 'Read', { file_path: `${app}/src/util.ts` }))
  for (let i = 0; i < 20; i++) mainTools[i].push(tool(`edit-${i}`, 'Edit', { file_path: `${app}/src/file${i}.ts` }))
  mainTools[1].push(tool('agent-1', 'Agent', { subagent_type: 'reviewer', prompt: 'review' }))
  mainTools[2].push(tool('skill-1', 'Skill', { skill: 'pdf' }))
  mainTools[3].push(tool('mcp-1', BIG_SERVER_TOOLS[0], { query: 'x' }))

  const main: Line[] = [
    userLine('app-main', app, base, 'please /deploy the app'),
    inventoryLine('app-main', app, base + 500, ['Bash', 'Read', ...BIG_SERVER_TOOLS]),
  ]
  mainTools.forEach((tools, i) => {
    main.push(assistantLine('app-main', app, base + (i + 1) * 1000, `app-main-msg-${i}`, i < 10 ? '2.1.0' : '2.1.5', tools, {
      input: 2000,
      output: 800,
      cacheRead: 30_000,
      cacheWrite: i < 10 ? 90_000 : 120_000,
    }))
  })
  writeJsonl(join(projectDir(home, APP_PROJECT), 'app-main.jsonl'), main)

  // A recent subagent transcript: one more junk read (the junk trend improves) and one recent
  // duplicate pair (duplicate reads stay active).
  writeJsonl(join(projectDir(home, APP_PROJECT), 'app-main', 'subagents', 'agent-r1.jsonl'), [
    assistantLine('agent-r1', app, recent, 'agent-r1-msg-0', '2.1.5', [
      tool('sub-junk', 'Read', { file_path: `${app}/node_modules/late/index.js` }),
      tool('sub-dupe-1', 'Read', { file_path: `${app}/src/app.ts` }),
      tool('sub-dupe-2', 'Read', { file_path: `${app}/src/app.ts` }),
    ], { input: 500, output: 100 }),
  ])

  // Two cheap peers: they load the large MCP inventory and make app-main a cost outlier.
  for (const sessionId of ['app-two', 'app-three']) {
    const ts = base + 2 * DAY_MS
    writeJsonl(join(projectDir(home, APP_PROJECT), `${sessionId}.jsonl`), [
      userLine(sessionId, app, ts, 'quick question'),
      inventoryLine(sessionId, app, ts + 500, BIG_SERVER_TOOLS),
      assistantLine(sessionId, app, ts + 1000, `${sessionId}-msg-0`, '2.1.5', [
        tool(`${sessionId}-r`, 'Read', { file_path: `${app}/README.md` }),
      ], { input: 1000, output: 200 }),
    ])
  }

  mkdirSync(svc, { recursive: true })
  const svcTs = base + 3 * DAY_MS
  writeJsonl(join(projectDir(home, SVC_PROJECT), 'svc-one.jsonl'), [
    userLine('svc-one', svc, svcTs, 'check the service'),
    assistantLine('svc-one', svc, svcTs + 1000, 'svc-one-msg-0', '2.1.5', [
      tool('svc-r', 'Read', { file_path: `${svc}/main.go` }),
    ], { input: 900, output: 150 }),
  ])

  // MCP servers configured globally and per project, none of them new.
  mkdirSync(join(home, '.claude'), { recursive: true })
  const settings = join(home, '.claude', 'settings.json')
  writeFileSync(settings, JSON.stringify({ mcpServers: { bigsrv: {}, oldsrv: {} } }))
  const projectMcp = join(svc, '.mcp.json')
  writeFileSync(projectMcp, JSON.stringify({ mcpServers: { 'unused:two': {}, 'idle-db': {} } }))
  backdate(settings, configTime)
  backdate(projectMcp, configTime)

  // Global agents, skills and commands, each with one used and one or more never used.
  const agents = join(home, '.claude', 'agents')
  mkdirSync(agents, { recursive: true })
  for (const name of ['reviewer', 'planner', 'writer']) writeFileSync(join(agents, `${name}.md`), `# ${name}\n`)
  for (const name of ['pdf', 'xlsx']) {
    mkdirSync(join(home, '.claude', 'skills', name), { recursive: true })
    writeFileSync(join(home, '.claude', 'skills', name, 'SKILL.md'), `# ${name}\n`)
  }
  const commands = join(home, '.claude', 'commands')
  mkdirSync(commands, { recursive: true })
  for (const name of ['deploy', 'lint', 'release']) writeFileSync(join(commands, `${name}.md`), `# ${name}\n`)

  writeFileSync(join(home, '.bashrc'), 'export BASH_MAX_OUTPUT_LENGTH=50000\n')
}
