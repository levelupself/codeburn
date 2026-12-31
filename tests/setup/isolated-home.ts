import { createRequire } from 'node:module'
import { afterAll } from 'vitest'

// Runs before every test file (see vitest.config.ts): the file gets a fresh synthetic home,
// cleared provider overrides, no network, and fails if it or its CLI children touch the host home.
const { isolateProcess } = createRequire(import.meta.url)('../helpers/isolation.cjs') as {
  isolateProcess(): { finish(): void }
}
const isolation = isolateProcess()
afterAll(() => isolation.finish())
