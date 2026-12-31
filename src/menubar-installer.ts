import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

/// Public GitHub repo that hosts signed macOS release builds. `/releases/latest` returns the
/// newest tagged release; we filter its assets list for our zipped .app bundle.
const RELEASE_API = 'https://api.github.com/repos/getagentseal/codeburn/releases/latest'
const APP_BUNDLE_NAME = 'CodeBurnMenubar.app'
const ASSET_PATTERN = /^CodeBurnMenubar-.*\.zip$/
const CHECKSUM_PATTERN = /^CodeBurnMenubar-.*\.zip\.sha256$/
const APP_PROCESS_NAME = 'CodeBurnMenubar'
const SUPPORTED_OS = 'darwin'
const MIN_MACOS_MAJOR = 14

export type InstallResult = { installedPath: string; launched: boolean }

export type ReleaseAsset = { name: string; browser_download_url: string }
type ReleaseResponse = { tag_name: string; assets: ReleaseAsset[] }
export type ResolvedAssets = { zip: ReleaseAsset; checksum: ReleaseAsset | null }

function userApplicationsDir(): string {
  return join(homedir(), 'Applications')
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function ensureSupportedPlatform(): Promise<void> {
  if (platform() !== SUPPORTED_OS) {
    throw new Error(`The menubar app is macOS only (detected: ${platform()}).`)
  }
  const major = Number((process.env.CODEBURN_FORCE_MACOS_MAJOR ?? '')
    || (await sysProductVersion()).split('.')[0])
  if (!Number.isFinite(major) || major < MIN_MACOS_MAJOR) {
    throw new Error(`macOS ${MIN_MACOS_MAJOR}+ required (detected ${major}).`)
  }
}

async function sysProductVersion(): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn('/usr/bin/sw_vers', ['-productVersion'])
    let out = ''
    proc.stdout.on('data', (chunk: Buffer) => { out += chunk.toString() })
    proc.on('error', reject)
    proc.on('close', (code) => {
      if (code !== 0) reject(new Error(`sw_vers exited with ${code}`))
      else resolve(out.trim())
    })
  })
}

async function fetchLatestReleaseAssets(): Promise<ResolvedAssets> {
  const response = await fetch(RELEASE_API, {
    headers: {
      'User-Agent': 'codeburn-menubar-installer',
      Accept: 'application/vnd.github+json',
    },
  })
  if (!response.ok) {
    throw new Error(`GitHub release lookup failed: HTTP ${response.status}`)
  }
  const body = await response.json() as ReleaseResponse
  const zip = body.assets.find(a => ASSET_PATTERN.test(a.name))
  if (!zip) {
    throw new Error(
      `No ${APP_BUNDLE_NAME} zip found in release ${body.tag_name}. ` +
      `Check https://github.com/getagentseal/codeburn/releases.`
    )
  }
  const checksum = body.assets.find(a => CHECKSUM_PATTERN.test(a.name)) ?? null
  return { zip, checksum }
}

async function verifyChecksum(archivePath: string, checksumUrl: string): Promise<void> {
  const response = await fetch(checksumUrl, {
    headers: { 'User-Agent': 'codeburn-menubar-installer' },
    redirect: 'follow',
  })
  if (!response.ok) {
    throw new Error(`Checksum download failed: HTTP ${response.status}`)
  }
  const text = await response.text()
  const expected = text.trim().split(/\s+/)[0]!.toLowerCase()
  const fileBytes = await readFile(archivePath)
  const actual = createHash('sha256').update(fileBytes).digest('hex')
  if (actual !== expected) {
    throw new Error(
      `Checksum mismatch for ${archivePath}.\n` +
      `  Expected: ${expected}\n` +
      `  Got:      ${actual}\n` +
      `The download may be corrupted or tampered with.`
    )
  }
}

async function downloadToFile(url: string, destPath: string): Promise<void> {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'codeburn-menubar-installer' },
    redirect: 'follow',
  })
  if (!response.ok || response.body === null) {
    throw new Error(`Download failed: HTTP ${response.status}`)
  }
  // fetch's ReadableStream needs to be wrapped for Node streams.
  const nodeStream = Readable.fromWeb(response.body as never)
  await pipeline(nodeStream, createWriteStream(destPath))
}

async function runCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { stdio: 'inherit' })
    proc.on('error', reject)
    proc.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} exited with status ${code}`))
    })
  })
}

async function isAppRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn('/usr/bin/pgrep', ['-f', APP_PROCESS_NAME])
    proc.on('close', (code) => resolve(code === 0))
    proc.on('error', () => resolve(false))
  })
}

async function killRunningApp(): Promise<void> {
  await new Promise<void>((resolve) => {
    const proc = spawn('/usr/bin/pkill', ['-f', APP_PROCESS_NAME])
    proc.on('close', () => resolve())
    proc.on('error', () => resolve())
  })
}

/// Every side effect the installer has. The default talks to the real network, filesystem
/// and processes; tests pass fixtures so the replacement transaction can be exercised
/// without downloading, launching, or touching a real Applications folder.
export type InstallerSystem = {
  applicationsDir(): string
  ensureSupportedPlatform(): Promise<void>
  fetchLatestReleaseAssets(): Promise<ResolvedAssets>
  downloadToFile(url: string, destPath: string): Promise<void>
  verifyChecksum(archivePath: string, checksumUrl: string): Promise<void>
  runCommand(command: string, args: string[]): Promise<void>
  isAppRunning(): Promise<boolean>
  killRunningApp(): Promise<void>
  exists(path: string): Promise<boolean>
  mkdir(path: string): Promise<void>
  mkdtemp(prefix: string): Promise<string>
  rename(from: string, to: string): Promise<void>
  rm(path: string): Promise<void>
  log(message: string): void
}

const nodeSystem: InstallerSystem = {
  applicationsDir: userApplicationsDir,
  ensureSupportedPlatform,
  fetchLatestReleaseAssets,
  downloadToFile,
  verifyChecksum,
  runCommand,
  isAppRunning,
  killRunningApp,
  exists,
  mkdir: async (path) => { await mkdir(path, { recursive: true }) },
  mkdtemp,
  rename,
  rm: (path) => rm(path, { recursive: true, force: true }),
  log: (message) => console.log(message),
}

export async function installMenubarApp(
  options: { force?: boolean } = {},
  system: InstallerSystem = nodeSystem,
): Promise<InstallResult> {
  await system.ensureSupportedPlatform()

  const appsDir = system.applicationsDir()
  const targetPath = join(appsDir, APP_BUNDLE_NAME)
  const alreadyInstalled = await system.exists(targetPath)

  if (alreadyInstalled && !options.force) {
    if (!(await system.isAppRunning())) {
      await system.runCommand('/usr/bin/open', [targetPath])
    }
    return { installedPath: targetPath, launched: true }
  }

  system.log('Looking up the latest CodeBurn Menubar release...')
  const { zip, checksum } = await system.fetchLatestReleaseAssets()

  // Stage inside the destination folder, so every rename below stays on one filesystem (a
  // system temp dir can be on another volume, where rename fails with EXDEV), and a folder
  // that refuses writes fails here, before anything is downloaded or replaced.
  await system.mkdir(appsDir)
  const stagingDir = await system.mkdtemp(join(appsDir, '.codeburn-menubar-'))
  let keepStaging = false
  try {
    const archivePath = join(stagingDir, zip.name)
    system.log(`Downloading ${zip.name}...`)
    await system.downloadToFile(zip.browser_download_url, archivePath)

    if (checksum) {
      system.log('Verifying checksum...')
      await system.verifyChecksum(archivePath, checksum.browser_download_url)
    } else {
      system.log('Warning: no checksum file found in release, skipping verification.')
    }

    system.log('Unpacking...')
    const unpackDir = join(stagingDir, 'new')
    await system.runCommand('/usr/bin/unzip', ['-q', archivePath, '-d', unpackDir])

    const unpackedApp = join(unpackDir, APP_BUNDLE_NAME)
    if (!(await system.exists(unpackedApp))) {
      throw new Error(`Archive did not contain ${APP_BUNDLE_NAME}.`)
    }

    // Clear Gatekeeper's quarantine xattr. Without this, the first launch shows the
    // "cannot verify developer" prompt even for a signed + notarized app when the bundle
    // was delivered via curl/fetch instead of the Mac App Store.
    await system.runCommand('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', unpackedApp]).catch(() => {})

    const backupPath = join(stagingDir, 'previous', APP_BUNDLE_NAME)
    if (alreadyInstalled) {
      // Kill the running copy before replacing its bundle so the user ends up on the new
      // version. The old bundle is moved aside, not deleted: until the new one is in place
      // it is the only working copy.
      await system.killRunningApp()
      await system.mkdir(dirname(backupPath))
      await system.rename(targetPath, backupPath)
    }
    try {
      await system.rename(unpackedApp, targetPath)
    } catch (err) {
      if (alreadyInstalled) {
        try {
          await system.rename(backupPath, targetPath)
        } catch (restoreErr) {
          keepStaging = true
          throw new Error(
            `${errorMessage(err)}. The previous version could not be moved back ` +
            `(${errorMessage(restoreErr)}); it is preserved at ${backupPath}. ` +
            `Move it to ${targetPath} to restore it.`,
          )
        }
      }
      throw err
    }

    system.log('Launching CodeBurn Menubar...')
    await system.runCommand('/usr/bin/open', [targetPath])
    return { installedPath: targetPath, launched: true }
  } finally {
    // Best effort: by now the install has either succeeded or been rolled back, so a
    // leftover staging folder must not turn that outcome into a failure.
    if (!keepStaging) {
      await system.rm(stagingDir).catch((err: unknown) => {
        system.log(`Warning: could not remove ${stagingDir} (${errorMessage(err)}); it is safe to delete.`)
      })
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
