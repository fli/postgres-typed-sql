# SQL compiler benchmarks

Run `pnpm build` with the pinned analyzer first. Use a disposable checkout and trusted SQL
and configuration. These checks exercise the SQL compiler independently of the TypeScript checker.

## Fresh processes and one changed query

```sh
node scripts/benchmark-prepared.mjs 250
```

This script creates an isolated project in a temporary directory. It reports cold preparation,
publication, a new worker with an unchanged project, artifact validation, declaration reads
and a same-size edit. It checks database startup, hit counts, runtime and declaration text and
rejection of the original artifact. Compare wall time alongside the number of analyzed statements.
Report the first build separately. Filesystem cache state can affect all runs.

## Reader comparison

Use a project with `cache.deterministic` enabled. Keep the receipt with the trusted producer's
outputs. The commands assume the config is in the current directory.

```sh
mkdir -p artifacts/performance
node dist/cli.js prepare --output artifacts/performance/queries.pts > artifacts/performance/receipt.json
node native/build.mjs reader artifacts/performance
node scripts/benchmark-reader.mjs postgres-typed-sql.config.mjs artifacts/performance/receipt.json artifacts/performance/pts_reader.node
```

The script alternates the JavaScript and Rust readers. It reports fresh artifact admission
separately from looking up all declarations with their source text in memory. It checks
every runtime module, checks rejection of edited buffers and compares every declaration.
The lookup loop excludes initial project validation, disk reads and editor transport.

## PostgreSQL comparison

On macOS or Linux, use a local PostgreSQL 18.3 development installation with `pg_config`,
server headers and PGXS. Run as an ordinary user. Use the actual library filename printed
by the first command.

```sh
node native/build.mjs postgres artifacts/performance
node scripts/benchmark-native.mjs artifacts/performance/postgres_typed_sql_analyzer.so postgres-typed-sql.config.mjs
```

The script uses the production native backend in a temporary cluster with TCP disabled.
It runs the same batches in both engines, checks declarations, runtime text, access evidence
and parameter analysis, and returns a failing status for differences. It separates cluster
startup and schema setup from statement analysis. Numeric PostgreSQL object identifiers
can vary across installations.
