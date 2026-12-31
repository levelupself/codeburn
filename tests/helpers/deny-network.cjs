// Loaded in every test process: by the Vitest setup, by CLI children through
// isolated-home.cjs, and by build subprocesses through NODE_OPTIONS. Never contacts a service.
const { syncBuiltinESMExports } = require('node:module')
const deny = () => { throw new Error('test: network disabled') }
let originals = null

function install() {
  if (originals) return
  const replacements = [
    [globalThis, 'fetch', async () => deny()],
    [require('node:net').Socket.prototype, 'connect', deny],
    [require('node:tls'), 'connect', deny],
    ...['node:http', 'node:https'].flatMap(protocol =>
      ['request', 'get'].map(name => [require(protocol), name, deny])),
  ]
  originals = replacements.map(([target, name]) => [target, name, Object.getOwnPropertyDescriptor(target, name)])
  for (const [target, name, replacement] of replacements) target[name] = replacement
  syncBuiltinESMExports()
}

function restore() {
  if (!originals) return
  for (const [target, name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(target, name, descriptor)
    else delete target[name]
  }
  originals = null
  syncBuiltinESMExports()
}

install()
module.exports = { install, restore }
