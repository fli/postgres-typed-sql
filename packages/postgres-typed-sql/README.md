# Postgres Typed SQL

Generate TypeScript queries using embedded PostgreSQL analysis, then execute them through a lossless, driver-independent runtime.

```sh
npm install --save-exact postgres-typed-sql@0.1.0-beta.42
```

Create `postgres-typed-sql.config.mjs`:

```js
import { defineConfig } from 'postgres-typed-sql'

export default defineConfig({ schema: './schema.sql', include: ['./src'] })
```

Write queries in `*.typed.sql` files with `:named` parameters, then generate:

```sh
npx postgres-typed-sql generate
```

## Checked operations

Beta.42 supports [transaction poolers](#transaction-poolers) in the scoped Node adapter.
The operation call, [result checks](#check-result-handling) and result types stay the same.
Rebuild prepared artifacts. Upgrade `postgres-typed-sql-migrate` to beta.10 if you use it.
If upgrading from beta.39, update analysis consumers for project analysis version 4 and generation analysis version 3.

Choose the files that are safe to run on their own. Add an `operations` list to the project configuration.
Each path names a directory or a single `.typed.sql` file within `include`. Existing projects opt in
one directory or file at a time.

```js
export default defineConfig({
  schema: './schema.sql',
  include: ['./src'],
  operations: ['./src/operations'],
})
```

For example, put this in `src/operations/rename-account.typed.sql`. The file is the operation.
PostgreSQL analysis supplies the input types, result columns and row bounds.

```sql
update accounts
set display_name = :display_name, revision = revision + 1
where id = :account_id and revision = :expected_revision
returning id, display_name
```

Share an adapter in infrastructure. Bind a database once at the start of each request or job.
Pass that database and the named operations to application code. Keep driver imports, legacy
helpers and generated-code factories in infrastructure.

```ts
import { createDatabase, nodePostgres } from 'postgres-typed-sql/adapters/node-postgres'
import { renameAccount } from './operations/rename-account.typed-sql.js'

// One shared pg.Pool with stable sessions on PostgreSQL 17+.
const adapter = nodePostgres({ pool })

// At request entry, in the local performance.now() clock.
const db = createDatabase(adapter, { deadlineAt: performance.now() + 2500, signal: request.signal })
const result = await db.execute(renameAccount, { accountId, expectedRevision, displayName })

if (result.cleanupErrors) reportCleanupSafely(result.cleanupErrors)

switch (result.kind) {
  case 'completed':
    return result.value
  case 'notCommitted':
    return handleFailure(result.error)
  case 'commitUnknown':
    return reconcileRename({ accountId, expectedRevision, displayName })
  case 'committedWithoutResult':
    return reloadAccount(accountId)
}
```

Supply the operation's named inputs in one object. A missing input, extra enumerable key or an
additional options argument fails before the adapter acquires a lease. Parameterless operations
can be called as `db.execute(operation)`.

The handlers above belong to the application. Keep reporting failures separate from the decision.
For operations that need reconciliation, pass a stable command ID as a parameter and store a receipt
under a unique key in the same statement or function. Bind the ID to the principal and payload.
The runner never retries. A stale business precondition can share a SQLSTATE with a transient failure.
An empty lookup can race a late commit. Reconcile or re-enter a proven same-key protocol before
replaying. Commit required delivery intents with the changes. External charges and messages also
need provider deduplication or an explicit reconciliation step.

| Result                   | What the caller knows about this attempt                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `completed`              | The database confirmed completion and generated checks produced a value. An expected business rejection can be a value, including when an audit row was committed. |
| `failed`                 | A read failed. Reads have only this case and `completed`.                                                                                                          |
| `notCommitted`           | The operation failed before it could commit or PostgreSQL rejected it.                                                                                             |
| `commitUnknown`          | The decision may have reached the server. Reconcile before considering replay.                                                                                     |
| `committedWithoutResult` | The write committed and the client could not produce its checked result.                                                                                           |

Invalid adapter configuration or stale generated metadata can throw during setup. Once configured,
`db.execute` reports failures through the result. Failures carry `error.phase`, `error.cause` and
`error.sqlState` for identified server rejections. Cleanup failures stay in `cleanupErrors` alongside the original result. A failed release
can accompany a completed write. Keep raw error diagnostics private.

### Deadlines and cancellation

`createDatabase(adapter, { deadlineAt, signal })` captures a finite absolute deadline in milliseconds
and an optional `AbortSignal`. Binding takes no connection. Each execution shares the remaining
budget, including pool wait, with the other work in that request. Pass the same `Database` to
helpers. Reserve time to respond and translate budgets to the receiving clock at process boundaries.
Use a fresh scope for a durable background job. The one-argument `createDatabase(adapter)`
continues to work without a runner deadline or cancellation.

The runner checks before encoding, checkout, beginning work and committing. It stops waiting on
abort or expiry and returns an unused late checkout once. Interruption before a commit is possible
gives a write `notCommitted`. Interruption during an implicit write or after dispatching `COMMIT`
gives `commitUnknown`. A terminal reply already observed survives subsequent timeout and cleanup
errors. A deadline normally has a `TimeoutError` cause. Cancellation carries the signal's reason.

Scoped execution with `pg` needs PostgreSQL 17 or newer. Choose the backend affinity at the pool
boundary. A connection string or a successful settings query cannot prove that a proxy will keep
assigning the same backend. Keep the default only when every connection has a stable session.

#### Stable sessions

`nodePostgres({ pool })` defaults to `affinity: 'session'`. The adapter reads `transaction_timeout`,
`statement_timeout` and `lock_timeout` from `pg_catalog.pg_settings` on first use of each physical
client. Keep that client pinned to the same backend with stable settings. Recycle clients after
changing the profile. Missing or invalid settings fail before the operation runs.

- A positive transaction limit within 90% of the remaining budget permits the usual execution plan.
  For a default operation on a warm connection that takes one statement exchange.
- A disabled or longer limit needs an explicit transaction. One setup exchange sends `BEGIN` and
  transaction-local limits. The adapter verifies each command tag and the transaction status before
  sending the operation. It disables and rearms the running transaction timer because just changing
  one positive limit to another can leave the old timer active. It caps the transaction at 90% of
  remaining time, the statement at 80% of that and lock waits at 80% of the statement limit,
  preserving tighter positive settings and rounding to whole milliseconds. The work and decision
  take one exchange each. An existing isolation or validation requirement shares this transaction.

#### Transaction poolers

For PgBouncer in transaction mode, change the shared adapter once. Use the same request scope
and generated operations.

```ts
const adapter = nodePostgres({ pool, affinity: 'transaction' })
```

Use the JavaScript `pg.Pool` with `pg` 8.21 or newer in the 8.x series. Wrappers must preserve
the client, its `Query` constructor and the [Submittable](https://node-postgres.com/apis/client)
overload. The proxy must keep a transaction on one primary backend and support extended protocol.
Statement pooling is unsupported. The option governs scoped operations. Existing statements and
unscoped databases still have no runner deadline.

1. The adapter sends `BEGIN` and `SHOW` together. It verifies the actual isolation, three limits
   and transaction status on each checkout. Time waiting for backend assignment counts against the
   request. A cancellation here leaves the application statement unsent.
2. At `READ COMMITTED`, the adapter sends any required local limits and the bound operation in one
   extended-protocol group. For a default plan the group also includes `COMMIT`. One terminal
   `Sync` makes a setup error skip the remaining commands. Once the group has been sent, loss of
   the decision can mean `commitUnknown`.
3. With `@validateBeforeCommit` or an explicit isolation level, the runner sends the decision
   separately. Failed validation still rolls back. When stronger isolation needs tighter limits,
   an additional verified `SET LOCAL` exchange keeps setup from taking the operation's snapshot.

| Scoped plan after application checkout                                    |                                                      Exchanges |
| ------------------------------------------------------------------------- | -------------------------------------------------------------: |
| Warm stable session, default plan and fitting transaction limit           |                                                              1 |
| Transaction pooler, default `READ COMMITTED` plan                         |                                                              2 |
| Transaction pooler, explicit `READ COMMITTED` or validation at that level |                                                              3 |
| Transaction pooler, stronger isolation                                    | Add 1 to the corresponding pooled plan if tightening is needed |

When tightening at `READ COMMITTED`, a fixed anonymous PL/pgSQL block subtracts the age of the
pinned transaction from the remaining budget measured at the first reply. This conservatively
counts some transit twice and needs a functioning database clock. The block preserves tighter
limits and resets and rearms the transaction timer together. An exhausted budget raises `PZ001`
and an incompatible profile raises `PZ002`. Application code can raise the same SQLSTATEs.
Allow PL/pgSQL and reserve the local setting `postgres_typed_sql.budget_ms`. Its empty placeholder
can remain after the transaction. No schema installation is needed.

#### Deployment

Keep finite role-level transaction and idle-in-transaction limits in case the host stops after
`BEGIN`. Avoid routines that override deadlines. Attach an error listener to the pool even when
the adapter discards unhealthy clients. On Vercel, share the pool per warm instance, call
[`attachDatabasePool`](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)
in application setup and keep each deadline and signal local to its request. Reserve response
time inside the invocation budget.

Statement timeout alone leaves deferred commit work uncovered. The margins allow time for an
ordinary rejection and cleanup. They cannot guarantee a hard wall-clock cutoff. Network delays,
event-loop stalls and non-interruptible commit work can outlast the caller. A disconnect cannot
undo an already sent write. Also configure the pool's connection timeout to bound its queue.

### Check result handling

TypeScript permits ignoring promises and awaited values. Add the optional semantic check in CI
alongside unused-variable, floating-promise and exhaustive-switch checks.

```sh
npm install --save-dev --save-exact tsrs@7.1.0
npx postgres-typed-sql check-results --project tsconfig.json
```

The checker follows a type-only result marker through aliases, casts and typed forwarding helpers.
It reports discarded expressions, including bare `await`, `void` and omitted tuple results from
`Promise.all`. It leaves ordinary local handling to the application. For direct SQL imports, add
`--runExternalCode` only in a trusted project to enable [content mapping](#typescript-content-mapper).
The checker uses the selected TypeScript program. Fix type errors before relying on its results.
The runtime and ordinary generation do not require tsrs.

For a stricter convention in feature modules, nominate one or more reviewed handlers.

```sh
npx postgres-typed-sql check-results --project tsconfig.json \
  --include src/features --handler 'src/database/results.ts#decide'
```

With `--handler`, return a typed result directly, pass it as the first argument to a named handler
or use `.then(decide)`. For example, `return decide(await db.execute(renameAccount, input))`
works with an imported alias of the selected export. A different function with the same name,
logging alone, a local assignment and a callback that ignores the result all fail this rule.
Repeat `--include` for more files or directories and `--handler` for more exports. Paths are relative
to `--root`, which defaults to the working directory. Omit `--include` to scan the project's source files.
Keep the handler outside the restricted files. Review its switch over the possible outcomes.
This local check cannot establish the correctness of a handler, trace arbitrary data flow or
recover types erased before a call.

### When a transaction is needed

An unannotated operation inherits the backend's default isolation. On a stable session with
fitting limits it uses one statement exchange after checkout.
PostgreSQL makes the commit decision. The adapter waits for completion before the runtime checks
the value. Two independent requirements can change the execution plan.

- `-- @isolation read committed`, `-- @isolation repeatable read` or `-- @isolation serializable` pins
  the snapshot policy before execution, even if the pool default differs. Isolation alone keeps
  the decision on the server.
- `-- @validateBeforeCommit` on a write makes generated field, cardinality and value checks a
  precondition of commit. This includes JSONB contracts. A failed check rolls the operation back.
  Its result type omits `committedWithoutResult`.

Use either header or both above the SQL. The compiler rejects them outside the selected files.
The runner acquires a single connection, checks capabilities, begins a transaction when required,
and releases or discards the lease exactly once. Callers cannot send transaction commands, override
the plan, or access provisional results through `db.execute`. A missing transaction capability fails
before SQL dispatch.

For ordered database work, call a PostgreSQL function from the entry statement. Place conditional
writes, mandatory row checks, receipts and outbox entries in that decision. A zero-row update
can be a valid outcome. The runner never decides that a missing row is a business error. A
standalone lock ends before the next invocation. The compiler rejects lock-only helpers, `CALL`
and visible built-in session lock or `set_config` calls in operations. It treats visible opaque
routines conservatively as potential writes, even when marked `STABLE`.

### Review and connection requirements

```sh
npx postgres-typed-sql operations > operations.json
npx postgres-typed-sql operations --check operations.json
```

The operation snapshot commands use project analysis and require Node.js 22.15 or newer.
The first command prints a deterministic JSON snapshot. Review and keep it with the project. The
second checks it in CI, including for [direct SQL imports](#typescript-content-mapper). The snapshot lists
entry paths, names, PostgreSQL types, generated TypeScript declarations, NULL policies and admission
evidence, result bounds, access evidence, execution requirements and compiled SQL hashes.
Review changes to routine bodies, permissions and other schema dependencies separately.

In project analysis, an operation has a `descriptor.operation` plan and `exports.executor` is
`null`. A write classification includes
conservative routing for volatile queries. It does not establish that a mutation happened.

Use a dedicated `pg.Pool` with `getTransactionStatus()` support, the
[session settings below](#existing-statements) and a known default isolation level, usually
`READ COMMITTED`. Supply a primary with no ambient transaction. The pool must grant exclusive access through release. The adapter
checks transaction status and completion tags. It cannot verify every session setting or the
behavior of schema code. Review routines, triggers, policies and extensions for hidden writes
and session changes. Keep session state local to the transaction. The write outcomes describe
transactional data in this database. Sequences, external effects and replication durability have
their own semantics.

Other runtimes can import `createDatabase`, `DatabaseScope` and `ScopedDatabaseAdapter` from
`postgres-typed-sql/runtime`. A scoped adapter supplies `acquireFor(scope, plan)` and must provide
an exclusive lease with a server-enforced bound that fits the remaining budget. Return a lease with
`requiresSetup: true` when `transaction.begin` must install it. Refuse unsupported plans before work.
An adapter with only `DatabaseAdapter.acquire()` is rejected at scoped construction.

A lease executes one statement using positional raw text and validates
field names, order and format. Return `executed` or `invalidResult` only after confirmed completion,
including implicit commit. Return `rejected` only on a definitive rejection. Throw if the outcome
is uncertain. A stateless adapter can omit `transaction`. A transactional adapter also supplies
`begin`, `commit` and `rollback` on that same lease and checks the final command tag. Honor
`release(true)` by preventing reuse immediately, even with an outstanding request or asynchronous
shutdown. On `release(false)`, verify idle health before reuse. Observe late cleanup errors in the
adapter when the caller has already left. A caller-owned client and a bare `PostgresExecutor` lack
these guarantees. Use the same runtime instance for generated operations and the database.

## Existing statements

Files outside `operations` keep their generated statement and default callable. Execute those
with a caller-owned, configured client or pool.

```ts
import { nodePostgres } from 'postgres-typed-sql/adapters/node-postgres'
import findAccount from './findAccount.typed-sql.js'

const db = nodePostgres({ pool })
const account = await findAccount(db, { email: 'reader@example.com' })
```

The statement adapter sends one application query per execution. Configure every client or
pool connection with UTF8 client encoding, `DateStyle=ISO,YMD`, `IntervalStyle=postgres`,
`TimeZone=UTC`, `bytea_output=hex`, and `extra_float_digits=3`. Use a schema and search path
compatible with the ones used to generate the statements. The adapter does not verify session
settings or database types. Incompatible settings or schema changes can cause incorrect values
or decoding errors.

If you implement a custom transport with `createPostgresExecutor`, use `request.columnNames`
in place of `request.columns`. Check the actual field count, names, order, and text format even
when the result has no rows. Return `{ rows, rowCount }` with positional raw text or SQL NULL
values. Remove any use of `request.parameters` and any returned `columnTypes`; the runtime now
uses the generated statement metadata to encode and decode values.

Install the driver in the application. Only load trusted schema and configuration files.

Direct imports and `openQueryProject()` can reuse catalog lookups within one analysis database. Set
`assumeStableAnalysisCatalog: true` in the SQL config only if analyzing statements leaves the catalog
and its name resolution stable for the session. This includes code reached during PostgreSQL parsing,
such as type input functions. Catalog contents, search path, and settings that affect catalog output
must stay stable. The default is `false`. The worker discards its database and catalog results after
an analysis error or when the project closes. By itself, this option still runs native statement
analysis for each request.

Set `assumeRepeatableProjectionAnalysis: true` to reuse JSONB contract projections across
`compile()`, `analyze()`, and `analyzeProject()` calls in one analysis database. The worker
discards these results with the database after an analysis error or when the project closes.
Enable this option only if the catalog and name resolution stay stable for the session and
repeated native analysis of each projection produces the same result without observable side
effects. PostgreSQL can run code during parsing, including type input functions and domain checks.
For example, a domain check that advances a sequence makes a projection unsuitable for reuse.
This option defaults to `false` and applies independently of catalog query reuse.

Set `assumeRepeatableStatementAnalysis: true` to reuse results for unchanged files across
`analyzeProject()` calls in one worker database. Enable it only if all statement analysis,
including projections, is deterministic, independent of other statements, and free of observable
side effects. The catalog and name resolution must stay stable for the session.
With `assumeStableAnalysisCatalog: true` as well, the worker can reuse analysis of index
expressions and predicates under the same conditions.
The worker retains only the most recent project's statements and drops them on analysis error
or close. Each call still reads every file and verifies paths, source hashes, and configuration inputs.
`compile()` and `analyze()` still analyze the supplied SQL. This option defaults to `false`
and works independently of both reuse options above.

## Reuse analysis across builds

For deterministic projects, use Node.js 22.15 or newer and opt in through the SQL config.

```js
import { defineConfig } from 'postgres-typed-sql'

export default defineConfig({
  schema: './schema.sql',
  include: ['./src'],
  cache: { deterministic: true },
})
```

Only enable this if the same inputs always produce the same result across fresh databases.
SQL analysis and projections must be independent, side-effect free and insensitive to order.
Catalog contents, search paths and settings affecting analysis must remain stable. Schema
construction must also be repeatable. Avoid sequence-dependent checks, time-dependent defaults
that affect analysis and untracked inputs. Declare additional input files through
`configDependencies` when calling `openQueryProject`. Leave the cache off if these guarantees
do not hold. Existing session-only reuse options do not enable persistence.

The CLI, `generateTypedSql()`, the project API and direct imports can all reuse saved analysis.
Project sessions also reuse the generated catalog. A direct import saves its result only when
the text matches the file on disk. Unsaved editor buffers still get live analysis.

Populating the cache adds work to the first generation. Keep persistence off for one-off
generation jobs that discard all saved state. For repeated runs, measure the first build and
subsequent builds separately. Schema images trade additional initial work and disk space for
faster startup after an edit.

The default cache is `node_modules/.cache/postgres-typed-sql` under the project root. Set
`cache.directory` to a common absolute directory to share results between trusted checkouts.
The cache keys include compiler and engine fingerprints, resolved settings and project-relative
source paths. File-backed projects also include the configuration module and its dependencies.
Programmatic generation uses the supplied settings and has its own cache identity. Individual
entries include a content hash, so reverting a query can reuse its previous result.

- An ordinary query edit refreshes only the changed entries. Prepared builds copy the unchanged
  ranges from the previous artifact without sending those statements through the worker.
- The generator records direct and transitive JSONB projection dependencies. Changing one
  invalidates its readers. For a given statement and schema, the cache can keep the
  current result and one prior projection variant. Returning to an earlier version
  still requires matching every recorded dependency. Refresh the complete prepared
  artifact after a projection change.
- Changes to the schema invalidate the catalog. For simple scalar tables, simple indexes and
  `ADD COLUMN`, the compiler reads PostgreSQL's column and index metadata. A simple
  `SELECT id FROM widget` can survive adding an unrelated column. `SELECT *` depends on
  every column. Changes to a selected or filtered column, or to a relevant index, invalidate
  the lookup. Embedded projects with extensions or JSONB projections can reuse simple
  lookups on ordinary heap tables when catalog resolution, column and index facts agree.
  For simple projections of literals and direct `public` function calls, the compiler
  checks the candidate overloads, applicable casts, enum labels and supported domain
  definitions. JSONB callers also depend on their projection queries. More complex
  expressions use the complete schema key.
- The compiler can recognize an exact schema prefix followed by up to 64 simple
  `CREATE TABLE public.name (...)` statements. It checks catalog evidence, excludes
  queries that may refer to a new table and searches up to eight previous additions.
  The new schema must load successfully.
- A change confined to the numbers in a final `LIMIT`, `OFFSET` or `LIMIT … OFFSET`
  can reuse the row bounds from before pagination. PostgreSQL must first identify
  the literal locations in an ordinary SELECT. The compiler accepts nonnegative
  decimal integers up to 2147483647, then recalculates the row count and return type.
  For SQL files of at least 4096 characters, changing named parameters can also reuse
  analysis if the positional SQL and directive semantics remain identical. The compiler
  checks for naming collisions and regenerates the public parameter names.
- The cache stores resolved statements separately from runtime and declaration rendering.
  A change confined to a renderer can regenerate its output without redoing SQL inference.
  Changes to configuration source bytes or semantic dependencies invalidate those entries.
  Original input hashes remain available even when leading schema comments are ignored.
- A checked journal records up to 64 batches or 4 MiB of changes beside the project index.
  Reopening still checks the inventory and source bytes. Torn or incompatible records
  fall back to the base index and per-query cache.

Use `project.lastReuse` or the `reuse` field returned by `generateTypedSql()` to inspect
hits, misses and whether the worker has opened PostgreSQL. Saved statements avoid starting
PostgreSQL when all required inputs, including any requested catalog, are already available.

Set `cache.schema: true` to save embedded database images. For ordered schema files the
compiler restores the longest matching checkpoint and applies the remaining files.
It retains up to four checkpoints per schema sequence. Only enable this option if every
checkpoint can survive a database restart without changing analysis. Temporary tables,
session-local settings and unlogged data can break this assumption. Images consume additional
disk space and add work to the initial build. The compiler reads and verifies the entire
image. It stores full zero-filled blocks sparsely and materializes writable database files
on first access. Use `cache.schema: 'blocks'` for compressed 512 KiB blocks shared across
checkpoints. Restores reassemble the whole image. A missing or damaged block forces an
earlier checkpoint or schema replay.

Use `cache.schema: 'incremental'` for an append-only schema file when **every saved
version is a restartable migration boundary**. This mode can resume within a file.
It checks the hash of the prior contents, restores the checkpoint and executes only the
appended SQL. Supported additions are simple tables, columns and single-table indexes
on explicitly qualified `public` tables. Start the addition with whitespace after a
complete, semicolon-terminated statement. Other changes replay the file. Keep the
default if a transaction, a session setting or temporary state needs to carry over
from a prior version.

For large cold projects, `cache.workers` accepts 1 (the default), 2, 3, 4 or `'auto'`.
Each worker owns its database. Only the primary writes schema checkpoints. The scheduler
distributes batches by source size and previous per-query analysis costs, then restores
the original path order. A failed parallel batch replays in order for diagnostics.
Automatic selection caps the count at four and the available CPU parallelism. Explicit
and automatic counts are upper bounds. The compiler also accounts for detected container
limits, average source size and a minimum of 128 statements per worker. These estimates
cannot guarantee a memory ceiling. Measure with the CPU and memory limits of your build
environment.

Use a private, trusted cache directory. Its contents can include SQL, schema data and executable
module text. Checksums detect accidental corruption. Anyone who can write the cache can also
replace its checksums. Deleting the cache between runs forces a fresh analysis. To remove
recognized entries written more than 30 days ago, run the following command when builds are idle.

```sh
npx postgres-typed-sql prune --older-than-days 30
```

### Prepare and consume a build artifact

```sh
npx postgres-typed-sql prepare --output .build/queries.pts
```

The command writes a packed file and prints a JSON receipt with the absolute file path,
SHA-256 digest, statement count and reuse statistics. The same workflow is available in code.

```js
import { openQueryProject, openPreparedProject } from 'postgres-typed-sql/project'

const project = await openQueryProject('./postgres-typed-sql.config.mjs')
let receipt
try {
  const prepared = await project.prepare()
  receipt = await prepared.write('.build/queries.pts')
} finally {
  await project.close()
}

// A separate process can receive the receipt from its trusted build coordinator.
const saved = await openPreparedProject('./postgres-typed-sql.config.mjs', receipt)
const executable = saved.compile(absoluteQueryPath, sourceText)
const declarations = saved.declarations(absoluteQueryPath, sourceText)
```

To transfer an artifact, copy the file, supply the new `file` path and keep the SHA-256
digest from the trusted producer. Keep the same relative layout, SQL, configuration,
declared dependencies, package, engine and Node version. Use relative paths in the SQL
configuration for portability. Native installations and external inputs can still depend
on machine-specific paths and binaries.

Opening verifies the digest, project identity, source inventory and bytes. Each lookup
checks the absolute path in the receiving checkout and the supplied content. A prepared
project is immutable and needs no close call. Rebuild after inputs change. The esbuild
and Vite plugins and the Turbopack loader accept `{ config, prepared: { file, sha256 } }`.
The adapter resolves the file relative to the SQL config and verifies it on opening.
Omit `prepared` to compile live buffers.

### Compile a single revision

Use `compileProject` with a config path and `cache.deterministic: true` to share one
analysis among multiple outputs. The worker closes before the promise resolves.

```js
import { compileProject } from 'postgres-typed-sql/project'

const build = await compileProject(configPath, {
  outputs: {
    analysis: true,
    provenance: true,
    catalog: true,
    runtime: true,
    declarations: true,
    prepared: 'runtime',
    generate: true,
  },
})
const receipt = await build.prepared.write('.build/runtime.pts')
const types = build.declarations(absoluteQueryPath, sourceText)
```

With no `outputs`, the result includes the analysis. Every result includes the revision,
config identity and work metrics. Runtime and declaration readers check the source digest.
Generation is opt-in. Use `generate: 'check'` to verify outputs without installing them.
Choose `prepared: true` for a complete artifact, or `'runtime'` or `'declarations'` for a
smaller artifact. A live revision supports the same selection with
`revision.write(file, 'declarations')`. Single-output packs require a compatible reader
and reject requests for the omitted output.

A build coordinator can pass a configuration object directly. To bind generation
to a verified schema, supply `expectedSchema` in load order. Each entry contains
an absolute path and the SHA-256 of the file bytes. `expectedGeneration` also
checks the resolved root and types destination before generation.

```js
const checked = await compileProject(
  { rootDir, schema: 'db/schema.sql', cache: { deterministic: true } },
  {
    expectedSchema: [{ path: absoluteSchemaPath, sha256: verifiedDigest }],
    expectedGeneration: { rootDir, typesOutput: absoluteTypesPath },
    outputs: { analysis: true, provenance: true, generate: 'check' },
  }
)
```

`checked.provenance.profile` records naming, extensions and JSONB contracts
for a consumer that must reanalyze existing queries on another schema. Supply
the SQL sources and referenced projection files separately.

### Read a previously verified revision

A coordinator that has already verified an immutable input revision can pass the pack
digest **and** the expected `configIdentity` to consumers. Get the identity from the CLI
receipt or `prepared.configIdentity`. Keep both values independently of the file.

```js
import { openImmutableProject } from 'postgres-typed-sql/reader'

const saved = await openImmutableProject(checkoutRoot, { file, sha256, configIdentity })
const declarations = saved.declarations(absoluteQueryPath, sourceText)
```

This entry point loads no configuration or database. It checks the pack digest, identity,
path and supplied SQL bytes. It cannot discover new files, schema edits or changed dependencies
in a working tree. Use `openPreparedProject` for independent checkout validation.

The esbuild and Vite plugins, Turbopack loader, content mapper and programmatic
`openBuildSession` accept the same immutable receipt. Use an absolute root for bundlers.
The content mapper resolves a relative root against its tsconfig directory. The artifact
path is relative to that root.

```js
const options = {
  immutable: { rootDir: checkoutRoot, file: '.build/runtime.pts', sha256, configIdentity },
}
```

For a no-emit mapper use a full or declaration-only pack. Supply `immutable` alone,
without `config`, `configDependencies`, `prepared` or `compiler`. The adapter watches
the artifact and checks every incoming buffer. It skips worker startup and checkout
discovery. Only use this route when the coordinator guarantees the exact input revision.

### Update a live project

For a deterministic project, an editor or build coordinator can send a complete list of
changed inputs. Pass normalized absolute paths, including changes to configuration dependencies,
schema files and projections. Call `update` before reading or generating an updated revision.

```js
import { openIncrementalProject } from 'postgres-typed-sql/project'

const project = await openIncrementalProject(configPath, { prewarm: true })
try {
  await project.generate()
  // After saving a file, provide every change since the previous update.
  const next = await project.update({ changed: [absoluteQueryPath], removed: [] })
  const declarations = next.declarations(absoluteQueryPath, sourceText)
  const writtenFiles = await project.generate()
  const revision = await next.archive(archiveDirectory, { appendOnly: true })
} finally {
  await project.close()
}
```

`update({})` asserts there were no changes. A missing change can leave a stale result.
With no watcher, `update()` checks the full project. `refresh()` always reopens and checks it.
`project.watchedFiles` lists tracked configuration inputs. `project.metrics` reports work in
the active session, including inventory scans, configuration reads, worker requests, database
queries and analyzed statements. Refreshing replaces that session. `prewarm` starts the
database and prepares shared projections in advance.

The first successful generation checks the entire output tree. Later calls stage changed
modules only, assuming the session exclusively owns generated files and destinations.
Inventory changes trigger full generation. For independent output verification, use
`project.generate({ check: true })`, `generateTypedSql(config, { check: true })` or
`npx postgres-typed-sql generate --check`. A stale, missing or modified output fails the
check without installing or removing generated files. Compiler caches may still be populated.
A saved output manifest lets a matching build verify the input and output bytes without
rebuilding the catalog or decoding complete statements.

Each `project.current` is immutable. Old revisions stay readable after edits or closing
the project. `next.write(file)` exports a complete pack. `next.archive(directory)` stores
content-addressed records, publishes the root last and returns the revision digest.
Use `appendOnly: true` only if published objects are guaranteed to remain intact. Otherwise
the writer checks and repairs existing objects. Keep the root digest with your build records.

```js
import { openAnalysisSnapshot } from 'postgres-typed-sql/reader'

const saved = await openAnalysisSnapshot(archiveDirectory, revision, checkoutRoot)
const evidence = (await saved.analysis(absoluteQueryPath)).accessEvidence
```

The reader verifies the root and loads and checks the requested bucket and statement on
demand. Keep the archive private. The cache prune command leaves archived revisions alone.

### Keep a compiler running

For repeated builds on Unix, start the local compiler in a terminal. Choose a short socket
path in a private directory. Both commands must use the same config and output paths.

```sh
npx postgres-typed-sql serve --socket .build/sql.sock --output .build/queries.pts
```

Run this command from another process whenever the build needs a fresh receipt.

```sh
npx postgres-typed-sql prepare --socket .build/sql.sock --output .build/queries.pts
```

The server serializes requests and reuses the worker, loaded schema and catalog. It refreshes
the project when tracked configuration inputs change. Stop it with Ctrl+C and restart it
after updating the package or Node. The client receives a receipt only after the output is
published successfully. Concurrent requests already waiting at the start of a scan share
the result. The server rechecks the destination before returning a cached receipt.

For interactive development, add `--watch --prewarm` to the server command. File events
are advisory. A request immediately after saving can still receive the preceding revision
until the event is delivered. Use an explicit change list with `openIncrementalProject` when
a host knows which files it just saved. Events can be delayed or dropped. A rename may cause a full inventory check,
watcher errors force a rescan, and the next update after 30 seconds reconciles all inputs.
Use the default server mode or an independent fresh verification for CI. The same development
watcher is available through `openIncrementalProject(configPath, { watch: true })`.

### Request individual results from the watch compiler

`requestCompilation` uses the same fixed socket, config and output as `serve --watch`.
Supply normalized absolute paths. Send the paths and SHA-256 values of newly saved SQL
files to avoid racing event delivery. Only the server chooses where to publish.

```js
import { requestCompilation } from 'postgres-typed-sql/project'

const request = (message) => requestCompilation(socket, configPath, packPath, message)
const saved = await request({
  operation: 'archive',
  changed: [{ path: absoluteQueryPath, sha256: savedSourceDigest }],
  removed: [],
})
const result = await request({
  operation: 'query',
  revision: saved.revision,
  path: absoluteQueryPath,
  content: unsavedText,
  output: 'declarations',
})
```

`archive` publishes changed objects under `packPath + '.objects'` and returns a revision
for `openAnalysisSnapshot`. Keep the directory append-only while in use. Use `update`
for an in-memory revision without publication, `info` to inspect the current revision or
`refresh` for a full reload. Omit `content` for the saved result. A query can request
`runtime`, `declarations` or `analysis`. An unsaved buffer stays private to the request.
A stale query revision or mismatched source digest fails.

Repeat `{ operation: 'wait', revision }` to watch for changes. A wait returns the current
revision after at most 25 seconds of idle polling. Pass a cancellation signal as the
fifth argument to disconnect. The server holds one live project and accepts up to 64
connections, with requests limited to 8 MiB and client responses to 64 MiB. Already
running database operations can finish after a disconnect.

### Optional native implementations

The default package uses the JavaScript reader and embedded PostgreSQL. There are no
installation hooks. Run either build command explicitly from the consuming project on
the target machine. Use only trusted local binaries and build tools.

**Rust reader.** With a current Rust toolchain, build the Node-API addon outside the
installed package and point the process that opens prepared files at it.

```sh
node node_modules/postgres-typed-sql/native/build.mjs reader .build/native
export POSTGRES_TYPED_SQL_READER="$PWD/.build/native/pts_reader.node"
```

The reader checks the pack index, verifies source hashes and returns declarations and
runtime modules in-process. It can also discover Unix source files and hash large batches
of SQL files using up to four threads. The host verifies project identity and receipt digests.
The benefit depends on the filesystem. Unset
`POSTGRES_TYPED_SQL_READER` to return to the portable reader.

**Native PostgreSQL.** On macOS or Linux, install PostgreSQL 18.3 with its server headers,
PGXS and a C compiler, then build the analyzer from the matching package sources.

```sh
pnpm add -D pg@8
PG_CONFIG="$(command -v pg_config)" node node_modules/postgres-typed-sql/native/build.mjs postgres .build/native
```

Set the SQL config's `native` option using the executable and library paths from this
installation. Use the actual filename printed by the build, which can end in `.dylib`
or `.so`.

```js
export default {
  schema: './schema.sql',
  native: {
    pgConfig: '/absolute/path/to/pg_config',
    library: './.build/native/postgres_typed_sql_analyzer.so',
  },
  cache: { deterministic: true },
}
```

The backend requires a non-root Unix user. It creates a disposable cluster with a private
Unix socket and TCP disabled. It never connects to an existing application database.
Only run trusted SQL and configuration. Analysis can execute database code with the
permissions of the local user. Native mode supports statement reuse, but embedded
schema images require the embedded backend. Remove `native` to switch back.

### TypeScript content mapper

The package uses `tsrs` for TypeScript 7.1 content mapping. To import `*.typed.sql` directly,
add the mapper to `tsconfig.json`. This example reads declarations from a prepared artifact.

```json
{
  "compilerOptions": { "noEmit": true },
  "contentMappers": [
    {
      "package": "postgres-typed-sql",
      "extensions": [".typed.sql"],
      "options": {
        "config": "./postgres-typed-sql.config.mjs",
        "prepared": { "file": ".build/queries.pts", "sha256": "<digest from the receipt>" }
      }
    }
  ]
}
```

Install `tsrs` as a development dependency in the consuming project. Run the following command
only in a trusted project because the mapper executes configuration code.

```sh
pnpm exec tsrs --project tsconfig.json --runExternalCode
```

Omit `prepared` for live editing so unsaved SQL buffers can be analyzed. To reuse a running
compiler, set `options.compiler` to `{ "socket": ".build/sql.sock", "output": ".build/queries.pts" }`.
With a watch compiler the mapper requests saved or unsaved results directly from the
shared session. With a strict compiler or extra config dependencies it checks a pack
and uses local analysis for unsaved buffers. Choose one of `compiler`, `immutable` and
`prepared`. Identical concurrent transforms
share work. Clients supporting cancellation can use `$/cancelRequest`. Setting
`options.latestOnly` to true reports superseded requests as diagnostics. Cancellation
suppresses a stale response and lets any database operation already in progress finish.

Paths in mapper options
are relative to the tsconfig file. For the [tsrs language server](https://github.com/oxc-project/tsrs/blob/main/docs/LSP.md#editor-setup),
open a trusted workspace that includes the installed mapper in `node_modules`. In a monorepo
with hoisted dependencies this may mean opening the repository root.
Live sessions map unambiguous parameter and result names back to the SQL text for editor
features. Prepared builds skip this work by default. Set `sourceMappings` to `true` or
`false` to override either default.

The mapper supplies declarations when the host requests `noEmit`. Set `declarations: false`
in its options for executable output instead. Emitting builds continue to receive the full
module. The bundler or runtime still needs its SQL loader.

### Declare nullable inputs

Parameters reject SQL NULL by default. `-- @nullable name` permits it only when analysis
proves that every modeled use accepts NULL. This includes a direct `INSERT ... SELECT`
whose `WHERE :name IS NOT NULL` condition prevents the insert when the input is NULL.

Use `-- @bindNull name` when the caller owns NULL admission, such as an optional argument
of a PL/pgSQL function whose body the analyzer cannot prove safe:

```sql
-- @bindNull acceptance_snapshot
select result
from public.reserve_paypal_checkout_approval(
  :public_id::uuid, :checkout_session_id::bigint, :environment::text,
  :client_id::text, :partner_merchant_id::text, :checkout_public_id::uuid,
  :acceptance_snapshot::jsonb
) as result
limit 1
```

Both declarations generate a required parameter property that accepts `null`.
`@bindNull` grants permission to bind SQL NULL; it does not establish that execution
will succeed. The analysis report keeps that permission separate from admission evidence. Each parameter’s
`nullAdmissionReasons` lists native evidence for a rejection or unresolved proof, with stable
codes and a compiled SQL UTF-8 byte offset when available. Strict `@nullable` errors include
the same evidence.
No input CTE is needed. A plain `null` JSON parameter means SQL NULL; `json(null)`
means a non-null JSON document containing JSON null.

### Declare a JSONB function result

For an ordinary object, declare `returns` with an object shape or an existing query projection:

```js
{
  schema: 'public',
  name: 'reserve_paypal_checkout_approval',
  argumentTypes: ['uuid', 'int8', 'text', 'text', 'text', 'uuid', 'jsonb'],
  returns: { projection: 'apps/web/src/features/checkout/load-paypal-checkout-approval.typed.sql' },
}
```

`returns` accepts the same shape grammar as nested fields. Declare exactly one of
`returns` and `variants`. An ordinary object needs no discriminator.

When a PL/pgSQL function returns different JSONB objects, add a string `kind` field to each
outcome in SQL. For example, return `jsonb_build_object('kind', 'unavailable')` when there is no
checkout and `jsonb_build_object('kind', 'ready', 'session', locked, 'payment', payment, 'buyer', buyer)`
when it is ready.

Declare the function's result in `postgres-typed-sql.config.mjs`. Each key under `variants`
is a possible value of `kind`. The fields listed for that variant are required by default.

```js
import { defineConfig } from 'postgres-typed-sql'

export default defineConfig({
  schema: './schema.sql',
  jsonbFunctionContracts: [
    {
      schema: 'public',
      name: 'prepare_checkout_buyer_draft',
      argumentTypes: ['uuid', 'bytea'],
      variants: {
        unavailable: {},
        ready: {
          session: { object: { publicId: 'string', pricingDetails: 'json' } },
          payment: { object: { paymentStarted: 'boolean' } },
          buyer: { projection: 'apps/web/src/features/checkout/load-checkout-buyer-state.typed.sql' },
        },
      },
    },
  ],
})
```

A `variants` shape can also appear inside `returns`, an object field, an array, or another
variant. Each `variants` map must contain at least two alternatives. The generator adds the
required literal `kind` field, so do not declare it in a branch.

```js
returns: { object: {
  result: { variants: { found: { count: 'int4' }, missing: {} } },
  history: { array: { variants: { found: { count: 'int4' }, missing: {} } } },
  previous: { optional: { nullable: { variants: { found: { count: 'int4' }, missing: {} } } } },
} }
```

`optional` permits a field to be absent. `nullable` permits its value to be JSON null.
Use both when either is valid.

Add the other fields the application reads to the contract. The keys in each object are the
wire names. Generated properties follow `naming.structuredJsonFields`. Unlisted fields are
preserved as generic JSON at runtime and aren't part of the generated TypeScript type.

`projection` names a typed SQL file relative to `rootDir`. Its selected columns define the
JSON object fields, their wire names, codecs, and nullability. Analysis uses the original
statement's result columns, so `UPDATE ... RETURNING` and data-modifying CTEs work as
projections without executing their writes. The generator tracks the file
as an input. Use `{ nullable: { projection: '...' } }` when the object itself may be null.
The function must produce the same object shape as the projection. The decoder checks it
when the function result is read.

Projection properties follow `naming.resultColumns`, matching the standalone query row.
JSON columns within a projection decode to `PgJson` documents with the same nested
interpretation as standalone results. Fields inside those documents follow
`naming.structuredJsonFields`. Ordinary contract object fields also use
`naming.structuredJsonFields`.

PostgreSQL serializes both a SQL NULL JSON column and a JSON-null document as JSON null
inside a row object. A nullable projected JSON column decodes that wire null to SQL `null`.
A nonnullable projected JSON column retains a `PgJson` document with `value: null`.
Use an explicit SQL discriminator if that original distinction is required. SQL arrays
lose lower bounds when converted to JSON, so their projected values retain the JSON
representation rather than pretending to recover a `PgArray`. Custom JSON casts also
retain their JSON representation. Reversible scalars, including bytea, bigint and
microsecond timestamps, use their standalone SQL value types.
Projected bytea remains a `Uint8Array`. If its bytes are edited, the enclosing document's
`source` reflects the edit through its generated codec, so subsequent JSON bindings send
the current bytes. Documents without bytea retain their original source text.

JSON parameters accept plain objects with `undefined` properties. Encoding omits those
properties recursively and preserves explicit `null`. An `undefined` array element or a
top-level `undefined` JSON input is invalid.

Use the function as a direct result expression in a typed SQL query:

```sql
select public.prepare_checkout_buyer_draft(
  :checkout_session_public_id::uuid,
  :browser_binding_token_hash::bytea
) as result
```

Regenerate the query, then branch on the decoded document's `value.kind`:

```ts
const { result } = await prepareCheckoutBuyerDraft(db, { checkoutSessionPublicId, browserBindingTokenHash })
if (result?.value.kind === 'ready') {
  const sessionId: string = result.value.session.publicId
  const paymentStarted: boolean = result.value.payment.paymentStarted
  const revision = BigInt(result.value.buyer.revision)
}
```

The contract targets one PostgreSQL function overload declared `RETURNS jsonb` or
`RETURNS SETOF jsonb`. Each returned document is checked independently. Direct target
calls and direct range-function outputs support contracts, including lateral calls,
aliases, ordinality, and transparent CTE or subquery forwarding.
Use exact catalog type names for its declared input types in order, including defaulted inputs.
A string names a type in `pg_catalog` (for example, `int4` for `integer`). Use
`{ schema: 'app', name: 'checkout_id' }` for a type in another schema. PostgreSQL chooses the
overload; calls without a matching contract use the existing inference rules. The contract only
applies to the direct result column. A SQL transformation such as `function_call(...) -> 'session'`
does not send the full document to the decoder and uses the existing inference rules.

Use `'string'`, `'boolean'`, `'number'`, `'int4'`, `'null'`, or `'json'` for leaf values.
`'number'` decodes a JSON number as an exact `PgFiniteDecimal`. `'int4'` accepts an integer
within PostgreSQL's 32-bit signed range and decodes it as a JavaScript number. `'json'` leaves
the subtree generic and preserves exact numbers. Use `{ object: { ... } }` for nested objects
and `{ array: 'string' }` for an array of a given shape.

A required field with `{ nullable: 'string' }` can contain JSON null but must be present.
`{ optional: { nullable: 'string' } }` also permits the field to be absent. SQL NULL produces
a null column. Add `allowJsonNull: true` to accept a JSON null document, which produces a
`PgJson` with `value: null`. An unknown tag, missing required field, or wrong value type
raises a `PgExecutionError` in the `decode` phase.

### Construct typed JSON fixtures

Every generated statement exposes `jsonCodecs` keyed by its JSON result properties.
Use the existing `json` or `parseJson` constructor with that codec before any database call:

For example, generate `image-dimensions.typed.sql` from:

```sql
select jsonb_build_object('width', 1600::int4, 'height', 900::int4) as dimensions
```

Then construct the document with native-number fields:

```ts
import { json } from 'postgres-typed-sql/values'
import { imageDimensions } from './image-dimensions.typed-sql.js'

const dimensions = json({ width: 1600, height: 900 }, imageDimensions.jsonCodecs.dimensions)
```

Supply all fields required by the generated shape. The codec checks the same field names,
scalar interpretations, variants and nullability as execution. Generic `json(value)` still
uses exact decimal values for JSON numbers; a generated codec can instead interpret an
inferred PostgreSQL int4 as a native number. Rebuild fixtures with their codec when values
change so `value`, `source`, and `codec` stay consistent. Nested `PgJson` documents are
accepted only where a generated projection codec declares a JSON column boundary.

See the [consumer migration examples](https://github.com/fli/postgres-typed-sql/blob/main/docs/consumer-contract-migration.md) for the four consumer changes.
See [native value migration](https://github.com/fli/postgres-typed-sql/blob/main/docs/native-value-migration.md)
for nullable scalar filters, exact string IDs, RPC integer boundaries, and passing
decoded PgJson values to domain parsers.

Use the code for API details:

- [Value types](src/value-types.ts) and [constructors](src/values.ts).
- [Execution](src/runtime.ts) and [node-postgres connection requirements](src/adapters/node-postgres.ts).
- [Configuration](src/config.ts), [direct-import integration](src/content-mapper.ts), and [esbuild integration](src/esbuild.ts).
- [Analysis report types](src/generation-analysis.ts) and [executable examples](test/consumer).

For development, from the workspace root run `pnpm setup:worktree`, `pnpm build:engine` when the native engine needs building, and `pnpm test:all`.
The build, type checks, and installed-package checks use the pinned `tsrs` compiler. Tests that
inspect or transpile generated code also use the TypeScript JavaScript API. Neither compiler is
a runtime dependency.
