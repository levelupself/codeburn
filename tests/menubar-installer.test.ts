import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

import { installMenubarApp, type InstallerSystem } from '../src/menubar-installer.js'
import { createTestHome } from './helpers/test-home.js'

// Every side effect is a fixture: the "Applications folder" lives in a synthetic home, the
// release, download, unzip and launch are fakes, and no real process is ever started.
const APP = 'CodeBurnMenubar.app'

let home: string
let appsDir: string
let target: string

function fsError(code: string, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated failure, ${path}`), { code })
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))
}

async function writeBundle(path: string, version: string) {
  await mkdir(join(path, 'Contents'), { recursive: true })
  await writeFile(join(path, 'Contents', 'version.txt'), version)
}

async function bundleVersion(path: string): Promise<string | null> {
  return readFile(join(path, 'Contents', 'version.txt'), 'utf-8').catch(() => null)
}

type Fixture = {
  system: InstallerSystem
  commands: string[][]
  logs: string[]
  killed: () => number
}

function fixture(overrides: Partial<InstallerSystem> = {}): Fixture {
  const commands: string[][] = []
  const logs: string[] = []
  let killed = 0
  const system: InstallerSystem = {
    applicationsDir: () => appsDir,
    ensureSupportedPlatform: async () => {},
    fetchLatestReleaseAssets: async () => ({
      zip: { name: 'CodeBurnMenubar-9.9.9.zip', browser_download_url: 'https://example.invalid/app.zip' },
      checksum: null,
    }),
    downloadToFile: async (_url, dest) => writeFile(dest, 'zip bytes'),
    verifyChecksum: async () => {},
    runCommand: async (command, args) => {
      commands.push([command, ...args])
      if (command === '/usr/bin/unzip') await writeBundle(join(args[args.indexOf('-d') + 1]!, APP), 'new')
    },
    isAppRunning: async () => false,
    killRunningApp: async () => { killed++ },
    exists: path => stat(path).then(() => true, () => false),
    mkdir: async path => { await mkdir(path, { recursive: true }) },
    mkdtemp: prefix => mkdtemp(prefix),
    rename: (from, to) => rename(from, to),
    rm: path => rm(path, { recursive: true, force: true }),
    log: message => { logs.push(message) },
    ...overrides,
  }
  return { system, commands, logs, killed: () => killed }
}

const launches = (f: Fixture) => f.commands.filter(([command]) => command === '/usr/bin/open')

async function appsEntries(): Promise<string[]> {
  return (await readdir(appsDir)).sort()
}

beforeEach(async () => {
  home = await createTestHome('menubar-installer-')
  appsDir = join(home, 'Applications')
  target = join(appsDir, APP)
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('menubar install success', () => {
  it('replaces an installed bundle, launches it once and removes staging and backup paths', async () => {
    await writeBundle(target, 'old')
    const f = fixture()
    await expect(installMenubarApp({ force: true }, f.system)).resolves.toEqual({ installedPath: target, launched: true })
    expect(await bundleVersion(target)).toBe('new')
    expect(f.killed()).toBe(1)
    expect(launches(f)).toEqual([['/usr/bin/open', target]])
    expect(await appsEntries()).toEqual([APP])
  })

  it('installs into a missing Applications folder without killing anything', async () => {
    const f = fixture()
    await installMenubarApp({}, f.system)
    expect(await bundleVersion(target)).toBe('new')
    expect(f.killed()).toBe(0)
    expect(launches(f)).toEqual([['/usr/bin/open', target]])
    expect(await appsEntries()).toEqual([APP])
  })

  it('opens an existing install without downloading when not forced', async () => {
    await writeBundle(target, 'old')
    let fetched = false
    const f = fixture({ fetchLatestReleaseAssets: async () => { fetched = true; throw new Error('should not fetch') } })
    await installMenubarApp({}, f.system)
    expect(fetched).toBe(false)
    expect(await bundleVersion(target)).toBe('old')
    expect(launches(f)).toEqual([['/usr/bin/open', target]])
  })

  it('reports success when only cleanup fails after the new bundle is in place', async () => {
    await writeBundle(target, 'old')
    const f = fixture({
      rm: async path => { throw fsError('EBUSY', path) },
    })
    await expect(installMenubarApp({ force: true }, f.system)).resolves.toEqual({ installedPath: target, launched: true })
    expect(await bundleVersion(target)).toBe('new')
    expect(launches(f)).toEqual([['/usr/bin/open', target]])
    expect(f.logs.join('\n')).toMatch(/could not remove/)
  })
})

describe('menubar install failure keeps the previous bundle', () => {
  it('when the staged bundle is on another filesystem than Applications', async () => {
    await writeBundle(target, 'old')
    // Renames only work within the synthetic home's "volume"; a system temp dir is elsewhere.
    const f = fixture({
      rename: async (from, to) => {
        if (!isInside(from, home) || !isInside(to, home)) throw fsError('EXDEV', from)
        await rename(from, to)
      },
    })
    await installMenubarApp({ force: true }, f.system)
    expect(await bundleVersion(target)).toBe('new')
    expect(launches(f)).toEqual([['/usr/bin/open', target]])
    expect(await appsEntries()).toEqual([APP])
  })

  it('when moving the new bundle into place is denied', async () => {
    await writeBundle(target, 'old')
    const f = fixture({
      rename: async (from, to) => {
        if (to === target && (await bundleVersion(from)) === 'new') throw fsError('EACCES', to)
        await rename(from, to)
      },
    })
    await expect(installMenubarApp({ force: true }, f.system)).rejects.toThrow(/EACCES/)
    expect(await bundleVersion(target)).toBe('old')
    expect(launches(f)).toEqual([])
    expect(await appsEntries()).toEqual([APP])
  })

  it('when unpacking or copying the new bundle fails', async () => {
    await writeBundle(target, 'old')
    const commands: string[][] = []
    const f = fixture({
      runCommand: async (command, args) => {
        commands.push([command, ...args])
        if (command === '/usr/bin/unzip') throw new Error('/usr/bin/unzip exited with status 50')
      },
    })
    await expect(installMenubarApp({ force: true }, f.system)).rejects.toThrow(/unzip/)
    expect(await bundleVersion(target)).toBe('old')
    expect(f.killed()).toBe(0)
    expect(commands.map(([command]) => command)).toEqual(['/usr/bin/unzip'])
    expect(await appsEntries()).toEqual([APP])
  })

  it('when the Applications folder refuses a staging directory', async () => {
    await writeBundle(target, 'old')
    const f = fixture({
      mkdtemp: async prefix => {
        if (isInside(prefix, appsDir)) throw fsError('EACCES', prefix)
        return mkdtemp(prefix)
      },
      rename: async (from, to) => {
        if (isInside(to, appsDir)) throw fsError('EACCES', to)
        await rename(from, to)
      },
      rm: async path => {
        if (isInside(path, appsDir)) throw fsError('EACCES', path)
        await rm(path, { recursive: true, force: true })
      },
    })
    await expect(installMenubarApp({ force: true }, f.system)).rejects.toThrow(/EACCES/)
    expect(await bundleVersion(target)).toBe('old')
    expect(launches(f)).toEqual([])
  })

  it('and reports the original error when cleanup also fails', async () => {
    await writeBundle(target, 'old')
    const f = fixture({
      rename: async (from, to) => {
        if (to === target && (await bundleVersion(from)) === 'new') throw fsError('EACCES', to)
        await rename(from, to)
      },
      rm: async path => { throw fsError('EBUSY', path) },
    })
    await expect(installMenubarApp({ force: true }, f.system)).rejects.toThrow(/EACCES/)
    expect(await bundleVersion(target)).toBe('old')
    expect(launches(f)).toEqual([])
  })

  it('and keeps the backup, naming it, when restoring it also fails', async () => {
    await writeBundle(target, 'old')
    let backup = ''
    const f = fixture({
      rename: async (from, to) => {
        if (from === target) backup = to
        if (to === target) throw fsError('EACCES', to)
        await rename(from, to)
      },
    })
    const failure = installMenubarApp({ force: true }, f.system)
    await expect(failure).rejects.toThrow(/previous version/i)
    expect(backup).not.toBe('')
    await expect(failure).rejects.toThrow(backup)
    expect(await bundleVersion(backup)).toBe('old')
    expect(isInside(backup, appsDir)).toBe(true)
    expect(launches(f)).toEqual([])
  })
})
