import { configDefaults, defineConfig } from 'vitest/config'

// Heavyweight tests: they spawn the CLI or a build, or allocate tens of MB on purpose.
// `npm run test:unit` omits them for fast feedback; `npm test -- --run` and CI run both groups.
export const integrationTests = [
  'tests/build-offline.test.ts',
  'tests/cli-codex-repricing.test.ts',
  'tests/cli-menubar.test.ts',
  'tests/cli-plan.test.ts',
  'tests/cli-prototype-keys.test.ts',
  'tests/cli-report-quality.test.ts',
  'tests/codex-cache-large.test.ts',
]

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          exclude: [...configDefaults.exclude, ...integrationTests],
        },
      },
      {
        test: {
          name: 'integration',
          include: integrationTests,
        },
      },
    ],
  },
})
