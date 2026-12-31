import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

import { isolationSetupFiles } from '../../../vitest.config.js'

// Run only by tests/test-isolation-sentinel.test.ts, with a sentinel directory as the host home.
export default defineConfig({
  root: fileURLToPath(new URL('../../../', import.meta.url)),
  test: {
    include: ['tests/fixtures/isolation/*.probe.ts'],
    setupFiles: isolationSetupFiles,
  },
})
