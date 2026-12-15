# PostgreSQL tools

[postgres-typed-sql](packages/postgres-typed-sql/README.md) compiles SQL against PostgreSQL and generates typed TypeScript APIs. Install the public package with `pnpm add postgres-typed-sql`. The workspace root coordinates development and releases.

## Developing

Use Node 20.19 or later and the pinned pnpm version. The first engine build uses Docker. Run commands at the workspace root.

```sh
pnpm setup:worktree
pnpm build:engine
pnpm build
pnpm test:all
```

`setup:worktree` installs the lockfile without lifecycle scripts and restores verified engine inputs from the shared Git cache when available. `build:engine` builds the pinned PostgreSQL analyzer and PGlite in [engine-build](packages/engine-build/). The compiler stages the engine and native source in its own distribution. Only the compiler ships to npm.

For focused changes, run `pnpm typecheck`, `pnpm lint`, or `pnpm --filter postgres-typed-sql test:build` followed by `pnpm --filter postgres-typed-sql test`. Use a disposable PostgreSQL 18 database for `POSTGRES_TYPED_SQL_TEST_URL`. See [compiler benchmarks](docs/compiler-benchmarks.md) for performance work.

## Packaging

`pnpm pack:check` creates a compiler tarball under `artifacts/npm-pack/postgres-typed-sql` and installs it in a temporary directory. `pnpm pack:check:direct` reuses that archive. CI binds it to the tested commit through [the package receipt](tools/release/package-receipt.mjs) and uses the same bytes for Node compatibility and publication. To test the optional native paths with PostgreSQL 18 development files and Rust installed, run

```sh
node packages/postgres-typed-sql/scripts/native-package-check.mjs artifacts/npm-pack/postgres-typed-sql/*.tgz
```
