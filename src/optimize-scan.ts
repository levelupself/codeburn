import { stat } from 'fs/promises'
import { basename } from 'path'

import { readSessionLines } from './fs-utils.js'
import { discoverAllSessions } from './providers/index.js'
import { collectJsonlFiles } from './session-files.js'
import type { DateRange, ProjectSummary } from './types.js'

// Optimize's transcript scanner: reads the Claude transcripts in range and returns the evidence
// the detectors consume. Detection, caching and rendering live in optimize.ts and optimize-render.ts.

export type ToolCall = {
  name: string
  input: Record<string, unknown>
  sessionId: string
  project: string
  recent?: boolean
}

export type ApiCallMeta = {
  cacheCreationTokens: number
  version: string
  recent?: boolean
}

/// Transcript-derived evidence from the selected Claude projects only, plus the
/// invocation evidence that global ~/.claude setup checks read from every Claude
/// transcript in range ("never invoked in this period" must not depend on the selection).
export type ScanData = {
  toolCalls: ToolCall[]
  projectCwds: Set<string>
  apiCalls: ApiCallMeta[]
  setupToolCalls: ToolCall[]
  setupUserMessages: string[]
}

const FILE_READ_CONCURRENCY = 16
const RECENT_WINDOW_HOURS = 48
export const RECENT_WINDOW_MS = RECENT_WINDOW_HOURS * 60 * 60 * 1000

async function isFileStaleForRange(filePath: string, range: DateRange | undefined): Promise<boolean> {
  if (!range) return false
  try {
    const s = await stat(filePath)
    return s.mtimeMs < range.start.getTime()
  } catch { return false }
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let idx = 0
  async function next(): Promise<void> {
    while (idx < items.length) {
      const current = idx++
      await worker(items[current])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => next()))
}

type ScanFileResult = {
  calls: ToolCall[]
  cwds: string[]
  apiCalls: ApiCallMeta[]
  userMessages: string[]
}

function inRange(timestamp: string | undefined, range: DateRange | undefined): boolean {
  if (!range) return true
  if (!timestamp) return false
  const ts = new Date(timestamp)
  return ts >= range.start && ts <= range.end
}

function isRecent(timestamp: string | undefined, cutoff: number): boolean {
  if (!timestamp) return false
  return new Date(timestamp).getTime() >= cutoff
}

export async function scanJsonlFile(
  filePath: string,
  project: string,
  dateRange: DateRange | undefined,
  recentCutoffMs = Date.now() - RECENT_WINDOW_MS,
): Promise<ScanFileResult> {
  const calls: ToolCall[] = []
  const cwds: string[] = []
  const apiCalls: ApiCallMeta[] = []
  const userMessages: string[] = []
  const sessionId = basename(filePath, '.jsonl')
  let lastVersion = ''

  for await (const line of readSessionLines(filePath)) {
    if (!line.trim()) continue
    let entry: Record<string, unknown>
    try { entry = JSON.parse(line) } catch { continue }

    if (entry.version && typeof entry.version === 'string') lastVersion = entry.version

    const ts = typeof entry.timestamp === 'string' ? entry.timestamp : undefined
    const withinRange = inRange(ts, dateRange)
    const recent = isRecent(ts, recentCutoffMs)

    if (entry.cwd && typeof entry.cwd === 'string' && withinRange) cwds.push(entry.cwd)

    if (entry.type === 'user') {
      if (!withinRange) continue
      const msg = entry.message as Record<string, unknown> | undefined
      const msgContent = msg?.content
      if (typeof msgContent === 'string') {
        userMessages.push(msgContent)
      } else if (Array.isArray(msgContent)) {
        for (const block of msgContent) {
          if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
            userMessages.push(block.text)
          }
        }
      }
      continue
    }

    if (entry.type !== 'assistant') continue
    if (!withinRange) continue

    const msg = entry.message as Record<string, unknown> | undefined
    const usage = msg?.usage as Record<string, unknown> | undefined
    if (usage) {
      const cacheCreate = (usage.cache_creation_input_tokens as number) ?? 0
      if (cacheCreate > 0) apiCalls.push({ cacheCreationTokens: cacheCreate, version: lastVersion, recent })
    }

    const blocks = msg?.content
    if (!Array.isArray(blocks)) continue

    for (const block of blocks) {
      if (block.type !== 'tool_use') continue
      calls.push({
        name: block.name as string,
        input: (block.input as Record<string, unknown>) ?? {},
        sessionId,
        project,
        recent,
      })
    }
  }

  return { calls, cwds, apiCalls, userMessages }
}

/// Calls the global setup checks consult: agent/skill invocations and MCP server use.
function isSetupEvidenceCall(call: ToolCall): boolean {
  return call.name === 'Agent' || call.name === 'Task' || call.name === 'Skill' || call.name.startsWith('mcp__')
}

/// Claude project directories the selection actually contains Claude usage for. A
/// project name alone is not enough: providers merge into one project by name, so a
/// provider-filtered selection can carry a Claude project's name with no Claude sessions.
export function selectedClaudeProjects(projects: ProjectSummary[]): Set<string> {
  const selected = new Set<string>()
  for (const project of projects) {
    for (const session of project.sessions) {
      if (session.turns.some(turn => turn.assistantCalls.some(call => call.provider === 'claude'))) {
        selected.add(session.project)
      }
    }
  }
  return selected
}

export async function scanSessions(selectedProjects: Set<string>, dateRange?: DateRange): Promise<ScanData> {
  const sources = await discoverAllSessions('claude')
  const allCalls: ToolCall[] = []
  const allCwds = new Set<string>()
  const allApiCalls: ApiCallMeta[] = []
  const setupCalls: ToolCall[] = []
  const setupUserMessages: string[] = []

  const tasks: Array<{ file: string; project: string; selected: boolean }> = []
  for (const source of sources) {
    const files = await collectJsonlFiles(source.path)
    for (const file of files) {
      if (await isFileStaleForRange(file, dateRange)) continue
      tasks.push({ file, project: source.project, selected: selectedProjects.has(source.project) })
    }
  }

  await runWithConcurrency(tasks, FILE_READ_CONCURRENCY, async ({ file, project, selected }) => {
    const { calls, cwds, apiCalls, userMessages } = await scanJsonlFile(file, project, dateRange)
    for (const call of calls) if (isSetupEvidenceCall(call)) setupCalls.push(call)
    setupUserMessages.push(...userMessages)
    if (!selected) return
    allCalls.push(...calls)
    for (const cwd of cwds) allCwds.add(cwd)
    allApiCalls.push(...apiCalls)
  })

  return {
    toolCalls: allCalls,
    projectCwds: allCwds,
    apiCalls: allApiCalls,
    setupToolCalls: setupCalls,
    setupUserMessages,
  }
}
