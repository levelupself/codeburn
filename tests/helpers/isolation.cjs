// Synthetic-home isolation shared by the Vitest setup (tests/setup/isolated-home.ts) and the
// CLI child preload (isolated-home.cjs). Typed and documented for tests in test-home.ts.
const fs = require('node:fs')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

const repoRoot = path.resolve(__dirname, '..', '..')

// Every variable production code reads to locate provider data or caches. They are cleared so
// each default derives from the synthetic home.
const PATH_OVERRIDE_VARS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'FACTORY_DIR', 'QWEN_DATA_DIR', 'GOOSE_PATH_ROOT', 'CODEBURN_CACHE_DIR']

function homeVars(home) {
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
  }
}
const HOME_VARS = Object.keys(homeVars(''))

function isolateEnv(env, home) {
  for (const name of PATH_OVERRIDE_VARS) delete env[name]
  return Object.assign(env, homeVars(home), { CODEBURN_TEST_HOME: home })
}

function isInside(target, root) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// The guard records each host-home path to a log the owning test file checks after its tests,
// so a leak fails the run even when the code under test swallows the thrown error.
const appendFileSync = fs.appendFileSync
let guard = null
const originals = []

function toPath(arg) {
  if (typeof arg === 'string') return arg
  if (Buffer.isBuffer(arg)) return arg.toString()
  if (arg instanceof URL && arg.protocol === 'file:') return fileURLToPath(arg)
  return null
}

// Module resolution and Vite's workspace-root search probe each directory above the repository.
const ANCESTOR_MARKERS = ['package.json', 'pnpm-workspace.yaml', 'lerna.json']

function isToolingProbe(target) {
  if (isInside(repoRoot, target)) return true
  if (isInside(repoRoot, path.dirname(target)) && ANCESTOR_MARKERS.includes(path.basename(target))) return true
  for (let dir = path.dirname(repoRoot); ; dir = path.dirname(dir)) {
    if (isInside(target, path.join(dir, 'node_modules'))) return true
    if (dir === path.dirname(dir)) return false
  }
}

function blocked(arg) {
  const raw = guard && toPath(arg)
  if (!raw) return null
  const target = path.resolve(raw)
  if (!isInside(target, guard.hostHome) || guard.exempt.some(root => isInside(target, root))) return null
  if (isToolingProbe(target)) return null
  appendFileSync(guard.log, target + '\n')
  return new Error(`test isolation: access to host home path ${target}`)
}

// Fail the way each API fails: sync calls throw, promises reject, callbacks receive the error,
// and existence probes report a missing path.
const fail = {
  sync(error) { throw error },
  promise(error) { return Promise.reject(error) },
  callback(error, args) {
    const callback = args[args.length - 1]
    if (typeof callback !== 'function') throw error
    process.nextTick(callback, error)
  },
  exists(_error, args) {
    const callback = args[args.length - 1]
    if (typeof callback === 'function') process.nextTick(callback, false)
  },
  existsSync() { return false },
}

function wrap(fn, pathArgs, mode) {
  const wrapped = function (...args) {
    for (let i = 0; i < pathArgs; i++) {
      const error = blocked(args[i])
      if (error) return fail[mode](error, args)
    }
    return fn.apply(this, args)
  }
  for (const key of Reflect.ownKeys(fn)) {
    if (!['length', 'name', 'prototype', 'arguments', 'caller'].includes(key)) {
      Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(fn, key))
    }
  }
  if (typeof fn.native === 'function') wrapped.native = wrap(fn.native, pathArgs, mode)
  return wrapped
}

const ONE_PATH = [
  'access', 'appendFile', 'chmod', 'chown', 'lchmod', 'lchown', 'lstat', 'lutimes', 'mkdir', 'mkdtemp', 'open',
  'opendir', 'readdir', 'readFile', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'statfs', 'truncate', 'unlink',
  'utimes', 'writeFile',
]
const TWO_PATHS = ['copyFile', 'cp', 'link', 'rename', 'symlink']
const SYNC_ONLY = ['createReadStream', 'createWriteStream', 'openAsBlob', 'watch', 'watchFile', 'unwatchFile']

function patch(target, name, pathArgs, mode) {
  if (typeof target[name] === 'function') {
    originals.push([target, name, target[name]])
    target[name] = wrap(target[name], pathArgs, mode)
  }
}

function installHomeGuard({ hostHome, log }) {
  const home = path.resolve(hostHome)
  // The repository and temp dir may sit under the host home; neither holds provider data.
  const exempt = [repoRoot, os.tmpdir()].map(root => path.resolve(root)).filter(root => root !== home && isInside(root, home))
  const first = guard === null
  guard = { hostHome: home, exempt, log }
  if (!first) return

  for (const [names, pathArgs] of [[ONE_PATH, 1], [TWO_PATHS, 2]]) {
    for (const name of names) {
      patch(fs, name, pathArgs, 'callback')
      patch(fs, name + 'Sync', pathArgs, 'sync')
      patch(fs.promises, name, pathArgs, 'promise')
    }
  }
  for (const name of SYNC_ONLY) patch(fs, name, 1, 'sync')
  patch(fs, 'exists', 1, 'exists')
  patch(fs, 'existsSync', 1, 'existsSync')

  // node:sqlite opens databases natively, below the fs module.
  const load = Module._load
  originals.push([Module, '_load', load])
  let sqlite = null
  Module._load = function (request, ...rest) {
    const exports = load.call(this, request, ...rest)
    if (request !== 'node:sqlite' || typeof exports?.DatabaseSync !== 'function') return exports
    if (!sqlite) {
      sqlite = Object.create(exports)
      sqlite.DatabaseSync = class extends exports.DatabaseSync {
        constructor(location, ...args) {
          const error = blocked(location)
          if (error) throw error
          super(location, ...args)
        }
      }
    }
    return sqlite
  }
  Module.syncBuiltinESMExports()
}

function takeViolations(log) {
  const violations = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
  fs.writeFileSync(log, '')
  return violations
}

function requireEnv(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is unset: start CLI children through tests/helpers/test-home.ts`)
  return value
}

// For the Vitest setup: one synthetic root per test file, holding its home and violation log.
function isolateProcess() {
  const saved = { ...process.env }
  const hostHome = process.env.CODEBURN_TEST_HOST_HOME || os.homedir()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeburn-test-'))
  const home = path.join(root, 'home')
  const log = path.join(root, 'isolation.log')
  fs.mkdirSync(home)
  fs.writeFileSync(log, '')
  isolateEnv(process.env, home)
  Object.assign(process.env, { CODEBURN_TEST_HOST_HOME: hostHome, CODEBURN_TEST_ROOT: root, CODEBURN_TEST_ISOLATION_LOG: log })
  const network = require('./deny-network.cjs')
  network.install()
  installHomeGuard({ hostHome, log })
  return {
    finish() {
      try {
        const violations = takeViolations(log)
        if (violations.length > 0) {
          throw new Error(`Test isolation: host home accessed (${hostHome}):\n${[...new Set(violations)].join('\n')}`)
        }
      } finally {
        for (const [target, name, original] of originals.splice(0)) target[name] = original
        guard = null
        network.restore()
        Module.syncBuiltinESMExports()
        for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
        Object.assign(process.env, saved)
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  }
}

// For CLI children, whose environment comes from cliEnv() in test-home.ts.
function isolateChild() {
  const home = requireEnv('CODEBURN_TEST_HOME')
  installHomeGuard({ hostHome: requireEnv('CODEBURN_TEST_HOST_HOME'), log: requireEnv('CODEBURN_TEST_ISOLATION_LOG') })
  os.homedir = () => home
  Module.syncBuiltinESMExports()
}

module.exports = { repoRoot, PATH_OVERRIDE_VARS, HOME_VARS, isolateEnv, takeViolations, isolateProcess, isolateChild }
