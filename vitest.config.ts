import { configDefaults, defineConfig } from 'vitest/config'

// Heavyweight tests: they spawn the CLI or a build, or allocate tens of MB on purpose.
// `npm run test:unit` omits them for fast feedback; `npm test -- --run` and CI run both groups.
export const integrationTests = [
  'tests/build-offline.test.ts',
  'tests/cli-codex-repricing.test.ts',
  'tests/cli-cursor-repricing.test.ts',
  'tests/cli-menubar.test.ts',
  'tests/cli-plan.test.ts',
  'tests/cli-prototype-keys.test.ts',
  'tests/cli-report-quality.test.ts',
  'tests/codex-cache-large.test.ts',
  'tests/test-isolation-sentinel.test.ts',
]

// Every test file runs in its own synthetic home; see tests/helpers/test-home.ts.
export const isolationSetupFiles = ['tests/setup/isolated-home.ts']

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          setupFiles: isolationSetupFiles,
          exclude: [...configDefaults.exclude, ...integrationTests],
        },
      },
      {
        test: {
          name: 'integration',
          setupFiles: isolationSetupFiles,
          include: integrationTests,
          // Spawned CLIs and builds start slowly on loaded machines.
          testTimeout: 30_000,
        },
      },
    ],
  },
})
