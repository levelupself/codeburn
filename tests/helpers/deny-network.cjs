// Loaded in every test process: by the Vitest setup, by CLI children through
// isolated-home.cjs, and by build subprocesses through NODE_OPTIONS. Never contacts a service.
const { syncBuiltinESMExports } = require('node:module')
const deny = () => { throw new Error('test: network disabled') }
// fetch failures reject asynchronously, as real offline failures do. Yoga can then
// fall back from fetching its embedded data URI to decoding the same bytes locally.
globalThis.fetch = async () => deny()
require('node:net').Socket.prototype.connect = deny
require('node:tls').connect = deny
for (const protocol of ['node:http', 'node:https']) {
  require(protocol).request = deny
  require(protocol).get = deny
}
syncBuiltinESMExports()
