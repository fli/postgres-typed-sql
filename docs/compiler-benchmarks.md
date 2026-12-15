# SQL compiler benchmarks

Run `pnpm build` with the pinned analyzer from the workspace root, then `cd packages/postgres-typed-sql`. Use a disposable checkout and trusted SQL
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

## Incremental generation and storage

```sh
node scripts/benchmark-incremental.mjs 1000 30
WORKERS=4 node scripts/benchmark-incremental.mjs 1000 30
sh scripts/experiments/benchmark-linux.sh
node scripts/experiments/benchmark-revisions.mjs 100
```

The first argument is the query count and the second is the sample count. The script
creates and removes a temporary deterministic project. Repeat with 5000, 10000 or 50000
queries on a machine with enough disk space and memory. The JSON lines report elapsed
milliseconds, p50, p95 and p99, cache sizes, controller CPU time and high-water memory.
They also report observed controller garbage collection duration and, where V8 exposes
it, allocated bytes. These counters exclude the isolated database workers.
Worker metrics include database work, inventory scans, configuration reads, worker CPU
and the sum of worker memory high-water marks. This sum is an upper bound on simultaneous
worker peaks. It excludes separate native PostgreSQL processes.

The Linux script runs offline containers with 2 CPUs and 2 GiB, 4 CPUs and 2 GiB,
and 4 CPUs and 4 GiB. It needs Docker, cgroup v2 and the Node image locally. Override
`IMAGE`, `COUNT` or `SAMPLES` as needed. Check the cgroup memory peak in bytes and
`oom_kill` alongside database starts. An explicit worker count is an upper bound.

The unchanged case passes an authoritative empty change list. Separate edit cases change
a comment, a selected column, a join, a parameter and a scalar subquery. They include saving
the file and committing the generated output. The check case independently reads the tree and
outputs. Immutable pack admission requires an already verified revision. Keep those timings
separate. The script also fails if a warm analysis opens a database, a no-op wakes a worker,
or an ordinary edit reprocesses unrelated queries, rescans the project or rebuilds the catalog.
With fewer than 100 samples the p99 can simply be the slowest observation.
Use at least 13 samples to exceed the 64-batch journal limit. Two independent restarts
check the latest edited statement against the live result and require zero new analyses
and zero database starts.

The revision experiment adds six varied queries to the requested number of ordinary
lookups. It tests transitive JSONB projections, batched edits, moves and removals,
a truncated journal, additional tables and columns, changed enums and domains, overload
resolution, a new user cast, leading comments and restoring earlier revisions. It uses
`cache.schema: 'incremental'` with restartable schema inputs. After each scenario it
moves the cache aside, builds the same inputs again and compares all analysis fields,
the generated catalog and the revision digest. The reported compilation time includes
opening and closing a fresh worker. It excludes the clean reference build and comparison.
The separate batch measurement includes the rename and removal on disk.

## Large query edits

```sh
node scripts/experiments/benchmark-query-edits.mjs 7 180
```

The arguments select the number of samples and the number of correlated scalar
subqueries in a generated report. The script times saving the edited file, updating
the project and committing the generated module. It reports parameter renames, page
size changes and predicate edits separately. The first two must perform zero new
statement analyses. Each changed predicate requires a new analysis. After each group,
the script compares the final statement, including runtime and declaration text, with
a separate worker starting from an empty cache. Database startup and that reference
comparison are outside the edit timings.

## Profile a real project

```sh
node scripts/profile-analysis.mjs postgres-typed-sql.config.mjs > artifacts/performance/profile.json
node scripts/experiments/parallel.mjs postgres-typed-sql.config.mjs 1 2 4 2 1
```

Use a disposable, deterministic project. The first script measures initialization, batched
analysis and time inside database calls. A second sweep ranks individual queries with warm
metadata and checks their modules against the first pass. This sweep has different batching
and cannot be added to the first. The report contains local query names and should stay
private. The parallel experiment compares partitions and checks an ordered digest of every
statement. Measure the production API with the intended worker count as well. It also
verifies the combined project and publishes the index.

## Storage and transport experiments

```sh
python3 scripts/experiments/compare-mapping.py artifacts/performance/receipt.json
node scripts/experiments/benchmark-frames.mjs postgres-typed-sql.config.mjs
node scripts/experiments/benchmark-frames.mjs postgres-typed-sql.config.mjs --indexed
node scripts/experiments/benchmark-frames.mjs postgres-typed-sql.config.mjs --inspection
node scripts/experiments/benchmark-storage.mjs "$ROOT" "$PACK" "$SHA256" "$IDENTITY" "$ADDON"
```

The mapping experiment alternates reading and mapping a private, fixed copy of the pack
and verifies its SHA-256 digest each time. It isolates file loading and hashing in Python.
It does not time the Node reader. The frame experiment needs the PostgreSQL development
installation above, Make and patch. It patches a temporary copy of the staged C analyzer,
then compares native text results with a binary envelope containing raw counts, parameter
type identifiers, relation identifiers and nested JSON. It checks decoded analysis equality.
The indexed variant interns repeated variable references within a query scope and
counts the resolved relation references. The inspection variant compares compiler batches
(`text`) against the more verbose inspection format (`frames`). Both run the same
PostgreSQL statements in alternating order. Comparisons of the projected evidence run
outside the timers. These experiments build temporary extensions.

The storage experiment accepts a trusted complete pack, its root, expected digest,
configuration identity and optional absolute Rust reader path. It creates a private
SQLite database with the same runtime and declaration text. Each sample reads and hashes
the artifact, opens a reader, verifies a source and fetches one declaration. The `sqlite`
case seeks directly to its row. The `sqliteIndex` case also checks the complete inventory,
source hash syntax and payload lengths, matching the work of the pack readers. This
measures consumer startup. It does not compare transaction or concurrent writer throughput.
The script requires a Node version with `node:sqlite`. The package itself has no SQLite
dependency.

Keep elapsed-time comparisons on a dedicated host with the same filesystem, CPU quota
and memory budget. The ordinary tests check work counts, journal recovery, stale revision
rejection, exact generated text and deterministic ordering without wall-clock thresholds.
