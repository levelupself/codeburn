# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

- Run the full local suite with `npm test -- --run` (CI's gate); `npm run test:unit` is fast feedback that omits the integration group listed in `vitest.config.ts`. `npm run typecheck` checks production types, `npm run typecheck:test` checks tests and build/test config (`tsconfig.test.json`), and `npm run build` builds offline from the committed snapshot. See README Development for the explicit price-refresh workflow and Node/SQLite support floor.
- Pricing/cache and report-quality contracts, including provider coverage limits and the remaining Cursor cache work, are in `docs/cache-pricing.md`; process-isolated regressions are in `tests/cli-codex-repricing.test.ts` and `tests/cli-report-quality.test.ts`.
- Tests never see the real home: `tests/setup/isolated-home.ts` gives each file a synthetic home, clears provider overrides, denies network, and fails the file on any host-home access. Spawn CLI children only via `tests/helpers/test-home.ts` (`runCli`/`spawnCli`/`cliEnv`); a new provider path env var must be added to `PATH_OVERRIDE_VARS` in `tests/helpers/isolation.cjs` (`tests/test-isolation.test.ts` enforces it).
- Codex cache persistence and source fingerprint validation live in `src/codex-cache.ts`; failure recovery tests are in `tests/codex-cache-write.test.ts`. `CODEBURN_CACHE_DIR` redirects only some caches (see README Environment Variables); Cursor, price and FX caches still use `~/.cache/codeburn`, so it does not fully isolate experiments.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
