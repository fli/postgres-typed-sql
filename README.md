# PostgreSQL tools

[postgres-typed-sql](packages/postgres-typed-sql/README.md) compiles SQL against PostgreSQL and generates typed TypeScript APIs. Install the public package with `pnpm add --save-exact postgres-typed-sql@beta`. The workspace root coordinates development and releases.

[`postgres-typed-sql-migrate`](packages/migrate/README.md) replays ordinary SQL on native PostgreSQL, derives `db/schema.sql` and compiles queries against that revision. It can prepare a contribution on a moving branch and qualify an immutable release. Start with [the isolated walkthrough](packages/migrate/README.md#try-it-locally).

For a project using both tools, install the matching pair. The compiler provides the application runtime.

```sh
pnpm add --save-exact postgres-typed-sql@0.1.0-beta.39
pnpm add --save-dev --save-exact postgres-typed-sql-migrate@0.1.0-beta.1
pnpm exec pts-migrate --help
```

The root and [engine build](packages/engine-build/) are private. pnpm orders the workspace by package dependencies. The compiler consumes the engine at build time and the migration package uses the compiler's public project and reader exports.

## Developing

Use Node 22.15 or later for the workspace and pnpm 10.13.1. CI uses Node 24. The public compiler still supports Node 20.19. The first engine build uses Docker. Migration tests need a non-root Unix account, Git with `merge-file --object-id`, and native PostgreSQL 18 server and client tools. Set `PTS_PG_BIN` to the directory containing `initdb`, `postgres` and `pg_dump` if `pg_config --bindir` selects another version.

Run commands at the workspace root. `pnpm test:all` creates its own disposable PostgreSQL 18 database by default. Set `POSTGRES_TYPED_SQL_TEST_URL` only to select another dedicated test database, as CI does. The tests write to it.

```sh
pnpm setup:worktree
pnpm --filter @postgres-typed-sql/engine-build verify || pnpm build:engine
pnpm build
pnpm migrate --help
pnpm test:all
```

`setup:worktree` installs the lockfile without lifecycle scripts and restores verified engine inputs from the shared Git cache when available. `build:engine` builds the pinned PostgreSQL analyzer and PGlite in [engine-build](packages/engine-build/). The compiler stages the engine and native source in its own distribution.

For focused changes, run `pnpm typecheck`, `pnpm lint`, or `pnpm --filter postgres-typed-sql test:build` followed by `pnpm --filter postgres-typed-sql test`. After `pnpm build`, `pnpm --filter postgres-typed-sql-migrate test:build` and `pnpm --filter postgres-typed-sql-migrate test` run the focused migration suite on isolated clusters. See [compiler benchmarks](docs/compiler-benchmarks.md) for performance work.

## Pull requests and main

The [scope selector](tools/workspace/ci-scope.mjs) compares a PR merge candidate with its recorded first parent. Documentation-only edits get formatting and repository checks. Changes confined to the migration package get `pnpm test:migrate`, including the native PostgreSQL and Git tests. The compiler, shared build inputs, an unavailable comparison, and every main push get `pnpm test:all`. Only the full path produces both tarballs and the Node 20 compatibility result. The manual publication job accepts a successful main push for exactly the requested commit.

## Packaging

`pnpm pack:check` creates a compiler tarball under `artifacts/npm-pack/postgres-typed-sql` and installs it in a temporary directory. `pnpm pack:check:direct` reuses that archive. `pnpm pack:check:migrate` installs it with the migration tarball using npm and pnpm, verifies both resolve one compiler, type-checks external consumers and exercises both packages against Git and native PostgreSQL. [Runtime diagrams](docs/runtime-evidence.md) come from the installed code. CI binds each archive to the tested commit through [the package receipt](tools/release/package-receipt.mjs) and uses the same bytes for Node compatibility and publication. The manual release workflow checks the registry before and after a publish attempt. It holds a conflicting version and accepts an exact existing digest on retry. Select `compiler` in the Release workflow to publish the compiler alone. Select `both` to verify both receipts and confirm the exact compiler bytes on npm before publishing the migration package. Both use the `beta` tag. Each package needs its own npm trusted publisher for `release.yml` in the `npm` environment.

To test the optional native paths with PostgreSQL 18 development files and Rust installed, run

```sh
node packages/postgres-typed-sql/scripts/native-package-check.mjs artifacts/npm-pack/postgres-typed-sql/*.tgz
```
