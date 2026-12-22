# PostgreSQL tools

[postgres-typed-sql](packages/postgres-typed-sql/README.md) compiles SQL against PostgreSQL and generates typed TypeScript APIs. Install the public package with `pnpm add --save-exact postgres-typed-sql`. The workspace root coordinates development and releases.

[`postgres-typed-sql-migrate`](packages/migrate/README.md) replays ordinary SQL on native PostgreSQL, derives `db/schema.sql` and compiles queries against that revision. It can prepare a contribution on a moving branch and qualify an immutable release. Start with [the isolated walkthrough](packages/migrate/README.md#try-it-locally).

For a project using both tools, install the matching pair. The compiler provides the application runtime.

```sh
pnpm add --save-exact postgres-typed-sql
pnpm add --save-dev --save-exact postgres-typed-sql-migrate
pnpm exec pts-migrate --help
```

The root and [engine build](packages/engine-build/) are private. pnpm orders the workspace by package dependencies. The compiler consumes the engine at build time and the migration package uses the compiler's public project and reader exports.

## Developing

Use `mise run bootstrap`, `mise run build` or `mise run test` from the workspace root. Local tasks and CI read Node from [`.node-version`](.node-version) and pnpm from [`package.json`](package.json). The public compiler still supports Node 20.19. The first engine build uses Docker. Migration tests need a non-root Unix account, Git with `merge-file --object-id`, and native PostgreSQL 18 server and client tools. Set `PTS_PG_BIN` to the directory containing `initdb`, `postgres` and `pg_dump` if `pg_config --bindir` selects another version.

For an existing Node and pnpm installation, use the commands below. `pnpm test:all` creates its own disposable PostgreSQL 18 database by default. Set `POSTGRES_TYPED_SQL_TEST_URL` only to select another dedicated test database, as CI does. The tests write to it.

```sh
pnpm setup:worktree
pnpm engine:ensure
pnpm build
pnpm migrate --help
pnpm test:all
```

`setup:worktree` installs the lockfile without lifecycle scripts and restores verified engine inputs from the shared Git cache when available. `build:engine` builds the pinned PostgreSQL analyzer and PGlite in [engine-build](packages/engine-build/). The compiler stages the engine and native source in its own distribution.

For focused changes, run `pnpm typecheck`, `pnpm lint`, or `pnpm --filter postgres-typed-sql test:build` followed by `pnpm --filter postgres-typed-sql test`. After `pnpm build`, `pnpm --filter postgres-typed-sql-migrate test:build` and `pnpm --filter postgres-typed-sql-migrate test` run the focused migration suite on isolated clusters. See [compiler benchmarks](docs/compiler-benchmarks.md) for performance work.

## Pull requests and main

Run `mise run check` for source checks in a fresh checkout. It installs locked dependencies and checks both packages without staging the engine. Use `mise run land` from a clean branch to rebase linear commits onto the latest main, check the result and fast-forward main. If another change lands first, it retries from the new base. A conflict leaves your branch intact for manual resolution. Use a PR for discussion or outside contributions.

The [scope selector](tools/workspace/ci-scope.mjs) compares a PR merge candidate with its recorded first parent. Documentation-only edits get formatting and repository checks. Changes confined to the migration package get `pnpm test:migrate`, including the native PostgreSQL and Git tests. The compiler, shared build inputs, an unavailable comparison, and every main push get `pnpm test:all`. Only the full path produces both tarballs and the Node 20 compatibility result. The manual publication job accepts a successful main push for exactly the requested commit.

## Packaging

`pnpm pack:check` creates a compiler tarball under `artifacts/npm-pack/postgres-typed-sql` and installs it in a temporary directory. `pnpm pack:check:direct` reuses that archive. `pnpm pack:check:migrate` installs it with the migration tarball using npm and pnpm, verifies both resolve one compiler, type-checks external consumers and exercises both packages against Git and native PostgreSQL. [Runtime diagrams](docs/runtime-evidence.md) come from the installed code. CI binds each archive to the tested commit through [the package receipt](tools/release/package-receipt.mjs) and uses the same bytes for Node compatibility and publication.

The manual Release workflow uses a trusted publisher for each package scoped to `release.yml` and the `npm` environment. The default channel is `beta`. Select `latest` for an ordinary unversioned install. For a beta version published under `latest`, the workflow also asks npm to advance `beta` after verifying the published archive. The secondary tag requires the trusted publisher's separate [npm dist-tag permission](https://docs.npmjs.com/trusted-publishers#managing-dist-tags-with-trusted-publishing). The job checks the selected archive and primary tag for each package. An unconfirmed secondary tag fails the job as a partial publication. After resolving the permission issue, rerun the same release to reconcile the existing archives and retry only the missing secondary tag. A newer or ambiguous tag is left alone.

- `compiler` publishes the compiler alone.
- `migrate` tests the exact migration archive with its already published compiler in a read-only job. The publishing job verifies both digests and can only submit the migration archive. Use this when the compiler version is unchanged. A fresh compiler build may contain different database template bytes.
- `both` validates both archives up front and confirms the compiler on npm before submitting the migration package.

The publisher checks npm first. A matching digest completes the step. A conflict stops the release. After a submission the publisher checks for up to six minutes per package, even if the network response was lost. It never retries a write within the run. If confirmation times out, check the registry and reconcile the same CI archives before starting a new release.

To test the optional native paths with PostgreSQL 18 development files and Rust installed, run

```sh
node packages/postgres-typed-sql/scripts/native-package-check.mjs artifacts/npm-pack/postgres-typed-sql/*.tgz
```
