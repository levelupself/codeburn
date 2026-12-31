const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { isolateProcess } = require('../../helpers/isolation.cjs')

async function main() {
  const targets = [fs, fs.promises, Module, globalThis, require('node:net').Socket.prototype,
    require('node:tls'), require('node:http'), require('node:https')]
  const originals = targets.flatMap(target => Object.getOwnPropertyNames(target)
    .filter(name => typeof Object.getOwnPropertyDescriptor(target, name)?.value === 'function')
    .map(name => [target, name, target[name]]))
  const esmFs = await import('node:fs')
  const esmPromises = await import('node:fs/promises')
  const esmHttps = await import('node:https')
  const sentinel = fs.mkdtempSync(path.join(os.tmpdir(), 'codeburn-teardown-'))
  const marker = path.join(sentinel, 'marker')
  fs.writeFileSync(marker, 'sentinel')
  process.env.CODEBURN_TEST_HOST_HOME = sentinel
  const saved = { ...process.env }
  try {
    for (const leak of [false, true, false]) {
      const isolation = isolateProcess()
      const root = process.env.CODEBURN_TEST_ROOT
      assert.equal(fs.readFileSync(path.join(root, 'isolation.log'), 'utf8'), '')
      assert.throws(() => require('node:https').get('https://example.invalid'), /network disabled/)
      await assert.rejects(fetch('https://example.invalid'), /network disabled/)
      if (leak) {
        assert.equal(fs.existsSync(marker), false)
        assert.throws(() => isolation.finish(), /Test isolation: host home accessed/)
      } else {
        isolation.finish()
      }
      assert.deepEqual({ ...process.env }, saved)
      for (const [target, name, original] of originals) assert.equal(target[name], original, name)
      assert.equal(esmFs.readFileSync, fs.readFileSync)
      assert.equal(esmPromises.readFile, fs.promises.readFile)
      assert.equal(esmHttps.get, require('node:https').get)
      assert.equal(fs.existsSync(root), false)
      assert.equal(fs.readFileSync(marker, 'utf8'), 'sentinel')
    }
  } finally {
    fs.rmSync(sentinel, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
