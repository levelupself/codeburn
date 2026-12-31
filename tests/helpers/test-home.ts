import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

// Shared synthetic-home helpers. Every test file already runs in a fresh synthetic home with
// no network (tests/setup/isolated-home.ts); these give tests their own homes and start CLI
// children with the same isolation.
const isolation = createRequire(import.meta.url)('./isolation.cjs') as {
  repoRoot: string
  PATH_OVERRIDE_VARS: readonly string[]
  HOME_VARS: readonly string[]
  isolateEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv
  takeViolations(log: string): string[]
}

export const { repoRoot, PATH_OVERRIDE_VARS, HOME_VARS } = isolation
export const isolatedHomePreload = join(repoRoot, 'tests', 'helpers', 'isolated-home.cjs')
export const denyNetworkPreload = join(repoRoot, 'tests', 'helpers', 'deny-network.cjs')

function testEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is unset: tests/setup/isolated-home.ts did not run`)
  return value
}

/** The real home of the user running the suite; tests must never touch it. */
export function hostHome(): string {
  return testEnv('CODEBURN_TEST_HOST_HOME')
}

/** Host-home paths touched since the last call, which clears them so the file can still pass. */
export function takeIsolationViolations(): string[] {
  return isolation.takeViolations(testEnv('CODEBURN_TEST_ISOLATION_LOG'))
}

/** A new empty home inside this test file's synthetic root, removed with it after the file. */
export function createTestHome(prefix = 'home-'): Promise<string> {
  return mkdtemp(join(testEnv('CODEBURN_TEST_ROOT'), prefix))
}

/** Points this process's home and provider paths at `home`; call the result to restore them. */
export function applyTestHome(home: string): () => void {
  const names = [...PATH_OVERRIDE_VARS, ...HOME_VARS, 'CODEBURN_TEST_HOME']
  const saved = names.map(name => [name, process.env[name]] as const)
  isolation.isolateEnv(process.env, home)
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

/** Environment for a CLI child using `home`; `overrides` (undefined deletes) apply last. */
export function cliEnv(home: string, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env = isolation.isolateEnv({ ...process.env, TZ: 'UTC', CODEBURN_TZ: 'UTC', NODE_OPTIONS: '' }, home)
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[name]
    else env[name] = value
  }
  return env
}

/** Node arguments that load the isolation preload, then `preloads`, then tsx. */
export function cliNodeArgs(preloads: string[] = []): string[] {
  return ['--require', isolatedHomePreload, ...preloads.flatMap(preload => ['--require', preload]), '--import', 'tsx']
}

export interface CliOptions {
  /** Sets CODEBURN_CACHE_DIR; caches otherwise live under the home. */
  cacheDir?: string
  env?: Record<string, string | undefined>
  preloads?: string[]
  timeout?: number
}

function cliCommand(home: string, args: string[], options: CliOptions) {
  const env = cliEnv(home, { ...(options.cacheDir ? { CODEBURN_CACHE_DIR: options.cacheDir } : {}), ...options.env })
  return { argv: [...cliNodeArgs(options.preloads), 'src/cli.ts', ...args], env }
}

/** Runs `codeburn <args>` from source against `home`. */
export function runCli(home: string, args: string[], options: CliOptions = {}) {
  const { argv, env } = cliCommand(home, args, options)
  return spawnSync(process.execPath, argv, { cwd: repoRoot, env, encoding: 'utf8', timeout: options.timeout ?? 30_000 })
}

/** Starts `codeburn <args>` from source against `home` with piped stdio. */
export function spawnCli(home: string, args: string[], options: Omit<CliOptions, 'timeout'> = {}): ChildProcessWithoutNullStreams {
  const { argv, env } = cliCommand(home, args, options)
  return spawn(process.execPath, argv, { cwd: repoRoot, env, stdio: 'pipe' })
}
