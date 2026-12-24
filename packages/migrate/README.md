# PostgreSQL migrations

Write ordered SQL in `db/migrations`. PostgreSQL renders `db/schema.sql` and verifies each step. Develop against that same schema with `postgres-typed-sql`. A Git host can combine concurrent contributions and a deployment host can apply the resulting release without a checkout.

| Job              | Primary operation | What it establishes                                                           |
| ---------------- | ----------------- | ----------------------------------------------------------------------------- |
| Edit SQL         | `refresh`         | Update schema and generated projections from the working files.               |
| Test an edit     | `check`           | Verify the current files. Optionally use isolated, writable databases.        |
| Land a change    | `admit`           | Verify an actual commit against its expected parents and proposal.            |
| Build a release  | `qualify`         | Bind one Git snapshot, application digest, engine, upgrade paths and callers. |
| Inspect progress | `status`          | Report the next database action for a pinned release.                         |
| Deploy           | `apply`           | Recheck the live selection and reconcile the database under lock.             |

For a new project, start with [local development](#try-it-locally). For an existing database, [adopt a reviewed baseline](#adopting-a-populated-database). Keep business tests, fixtures, traffic control and release storage in the application.

Install the matching pair in your project with pnpm or npm. Keep the compiler in dependencies if your application imports its runtime. Check in the lockfile so other contributors and CI use the same versions.

```sh
pnpm add --save-exact postgres-typed-sql@0.1.0-beta.42
pnpm add --save-dev --save-exact postgres-typed-sql-migrate@0.1.0-beta.11
pnpm exec pts-migrate --help
```

With npm, run

```sh
npm install --save-exact postgres-typed-sql@0.1.0-beta.42
npm install --save-dev --save-exact postgres-typed-sql-migrate@0.1.0-beta.11
npx pts-migrate --help
```

The migration tool requires the exact compiler version above. A package manager's release age policy can select an older compiler and only warn about the mismatch. Keep both pins and review the lockfile and any workspace policy changes. The CLI checks the compiler and reader resolved by Node before starting PostgreSQL or opening a target connection. Applications using only the public compiler have no dependency on this package.

### Moving from beta.10 to beta.11

Keep compiler beta.42. Run `pts-migrate refresh` once and commit the result. PostgreSQL dump headers between statements are now omitted so that owner and tool comments cannot change the generated schema. Quoted routine bodies are preserved. Existing SQL keys and project bindings stay valid. Finish any interrupted work with its original runner before switching versions.

Projects with independently installed tables or routines can [replay their environment](#independently-installed-database-objects). Projects using only migrations need no new files or options.

### Moving from beta.9 to beta.10

Beta.10 pairs with compiler beta.42 for transaction-pooled application execution. Migration
behavior is unchanged. Keep migration connections on stable sessions and finish in-progress
deployments with the original pinned runner.

### Moving from beta.8 to beta.9

Beta.9 pairs with compiler beta.41 for scoped execution and result checks. Migration behavior is unchanged.
Complete in-progress deployments with the pinned runner and qualify new releases with the updated pair.

### Moving from beta.7 to beta.8

Upgrade the compiler to beta.40 alongside this package. Beta.8 preserves checked SQL operation plans when it replays retained callers. Existing projects can leave `operations` unset.

Finish interrupted deployments with the original pinned release and runner. Beta.8 opens beta.7 releases as historical evidence. Qualify a new release with the updated pair before deploying.

### Moving from beta.6 to beta.7

Beta.7 breaks the library API, CLI and release format. Upgrade the caller and runner together. The SQL directory, accepted history and native ledger stay in place. Finish any interrupted operation with its original archive and matching runner before switching. Keep earlier full releases as historical evidence or compact them with `retain`. They cannot execute on this runner.

| Replace                                                              | Use in beta.7                                                                                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `openPreview`, `withPreview`, session methods, `dev --`              | `refresh({root}, use)` for writing or `check({root}, use)` for verification. In the CLI append `-- program args...`.                  |
| `check(root)`, independent `writeReader`                             | `check({root}, async revision => revision.writeReader(path))`. The result separates `receipt` and `value`.                            |
| `capture`, `check --base`, `verifyCandidate`                         | Preserve the original full commit IDs in the host. Use `admit` with a direct, squash or merge commit.                                 |
| `qualify(root, {ref, base, from, ...})`                              | `qualify({root, commit, application, starts, consumers})`. Prefer `requalify` for minor recovery.                                     |
| `readArtifact`, `writeArtifact`, `describeRelease`, `releaseQueries` | Store `build.bytes` under `build.sha256`. Use `openArchive(expectedDigest, bytes)` and read verified properties, including `queries`. |
| `withRehearsal`                                                      | `rehearse(build, {from, populate, atBoundary}, final)` with a start selected from that build.                                         |
| `inspectTarget`, `inspectInstallation`, CLI `target`                 | `inspect(connection)` returns identity and `installation`. Use `inspect(connection, 'identity')` for identity alone.                  |
| `apply(deployment)`, `PTS_MIGRATE_CONSUMERS`                         | `apply(target, release)` and `target.observe()`. The CLI uses `PTS_MIGRATE_ROLLOUT`. Branch on `kind`.                                |
| `cleanup`, `cleanupSubject` in JavaScript                            | `inspectCleanup` with a local root, existing database or exact subject.                                                               |

Upgrading from before beta.6? Move `db/checks`, `db/exercises` and `db/upgrade` into application tests. Nonempty retired directories fail with `REMOVED_INPUT`. Prior releases keep their checks and exercises until retired. See the [beta.3 transition](#upgrading-a-beta3-installation) for an unbound native ledger.

## Try it locally

Use Node 22.15 or later and a non-root Linux or macOS account with native PostgreSQL 18 tools. Set `PTS_PG_BIN` to the directory containing `initdb`, `postgres` and `pg_dump` if `pg_config --bindir` picks a different version. Start in the project where you installed both packages. This example creates a disposable Git repository and needs no existing database.

```sh
tool="$PWD/node_modules/postgres-typed-sql-migrate/dist/cli.js"
demo="$(mktemp -d)"
cd "$demo"
git init -q -b main
git config user.name "Local example"
git config user.email "demo@example.invalid"
printf 'node_modules/\n' > .gitignore
git add .gitignore
git commit -qm 'Empty project'
base="$(git rev-parse HEAD)"

node "$tool" new create-tags
cat > db/migrations/000001_create-tags.sql <<'SQL'
CREATE TABLE course_lesson_tags(
  id integer PRIMARY KEY,
  colour text NOT NULL
);
INSERT INTO course_lesson_tags VALUES (1, 'blue');
SQL
printf 'SELECT colour FROM course_lesson_tags WHERE id = :id\n' > colour.typed.sql

node "$tool" refresh
node "$tool" show course_lesson_tags
node "$tool" check
node "$tool" check -- node -e 'console.log(process.env.PTS_MIGRATE_REVISION)'
git add db colour.typed.sql
git commit -qm 'Introduce lesson tags'
```

Git and project commands accept `--root <directory>`. Individual paths such as `--reader` and `--out` are relative to the invoking process. Target and archive-only operations need no checkout. Use `--json` for structured results and errors. A wrapped program owns stdout, so omit `--json` before the separator. Everything after `--` is forwarded as arguments without a shell.

### What to commit

```text
db/
  migrations/
    000001_create-tags.sql
    000002_add-position.sql
  schema.sql
colour.typed.sql
```

A migration occupies the next six-digit position, beginning at 1. Slugs use lowercase letters, digits and single hyphens. Each file must contain executable UTF-8 SQL. The parser rejects empty drafts, gaps, duplicates, a byte-order mark, transaction commands, session-level `SET`, mixed concurrent indexes and unsupported operations. Complete the current draft before running `new` again. All earlier files remain in place.

- **Before landing**, edit, replace, remove or reorder drafts. Another contributor may use exactly the same filename. Only the suffix beyond your recorded base can move.
- **After landing**, append corrections. A new step can preserve data, repair it or change a definition without changing the final schema text. The step identity covers its filename, byte digest and execution mode. Even whitespace changes to accepted SQL fail prefix verification.
- **For inspection**, use `history` for ordered digests and `show course_lesson_tags --at HEAD` for definitions from a snapshot. `diff course_lesson_tags --from HEAD` compares it to the worktree. Add `--to <ref>` to compare commits. These commands inspect parsed SQL without loading historical project code. They also read framed PostgreSQL dumps with a matching psql restriction key and trailing ledger SQL. They find relation references in the parsed statement tree. Dynamic SQL and references inside strings can be invisible.
- **For application checks**, `refresh` updates the schema using `pg_dump --schema-only` without owners, ACLs, tablespaces or the internal ledger. It removes the paired random psql framing lines. A query can fail after the schema is refreshed so the agent can inspect and correct it. `check` requires exact generated bytes and leaves tracked files alone. A compiler cache can be written under `node_modules`.

### Queries and live development

Default discovery includes `*.typed.sql`. The built-in compiler configuration uses `db/schema.sql` with a deterministic local cache. A `postgres-typed-sql.config.mjs` can customize the same root and schema. Existing `*.typed-sql.ts` or `postgres-typed-sql.types.ts` files select checked-in generation. Reserve those paths for the generator. To require committed modules from the first build, define `generatedFiles: true` once in your host's project options. Admission carries that requirement forward from the accepted tree. A local check alone cannot infer that all previous outputs were deleted.

```ts
import { check, refresh, withResources } from 'postgres-typed-sql-migrate'

const project = { root: process.cwd() }
const { receipt, value } = await check(project, async (revision) => {
  return Promise.all([revision.withDatabase(testRegistration), revision.withDatabase(testBilling)])
})
```

Each function receives `{url, revision, sql}`. Each borrow starts with a fresh writable copy of the same private database. Close application connections before returning. A failed borrow fails the operation, including a forgotten promise. The package drains admitted work before returning and rejects expired handles. A receipt contains the revision, history digest, position, schema and output digests and query count. It holds no connection URL. Without a callback, `value` is undefined and no application database is cloned.

`revision.sql` provides `sources`, `configIdentity`, `compile` and `declarations` when there is a compiler project. A SQL-only project can have no reader. Use `revision.writeReader('dist/item.pts')` or `pts-migrate check --reader dist/item.pts` for a verified file. Reopen it with `openImmutableProject` from `postgres-typed-sql/reader` using a local file path, expected SHA-256 and configuration identity. A transported path alone has no meaning.

For a watcher, use the same functions inside one resource scope.

```ts
await withResources(async (resources) => {
  await watcher.run(() => refresh({ ...project, resources }, runApplication))
})
```

Resources lazily allocate private clusters, partitioned by project, Git versus working files and configured engine path. Keep the toolchain stable for the scope. They keep the two most recent SQL templates per pool plus active borrows. A compatible prefix can supply a new suffix. Verified files are rechecked, executable configuration is reevaluated and application callbacks run every time. A warm template preserves previously generated seed values. Qualification always performs its own fresh replay. Optional `signal` cancellation is cooperative at operation boundaries. Make application work observe the same signal and finish promptly.

Use trusted SQL and JavaScript in an isolated job. A clone isolates normal database writes. The private server, its superuser and the local filesystem are shared within the job. Never supply deployment credentials to an untrusted project.

### pnpm and build tools

In the package owning the database, ordinary scripts suffice.

```json
{
  "scripts": {
    "db:refresh": "pts-migrate refresh",
    "db:check": "pts-migrate check",
    "test:db": "pts-migrate check -- vitest run",
    "dev": "pts-migrate refresh -- node server.mjs"
  }
}
```

Run `pnpm --filter api run test:db` for a package named `api`. The wrapper sets `DATABASE_URL`, private PostgreSQL settings, `PTS_MIGRATE_REVISION` and `PTS_MIGRATE_READER` (JSON metadata or `null`). It removes inherited `PG*` and `PTS_MIGRATE_*` settings, forwards termination and returns the program's exit code. The default reader expires with the child. All workers of one command share **one database**. Give parallel writers independent borrows if they need isolation.

With Turborepo, run the wrapper inside the owning task and pass `PTS_PG_BIN` through if needed. Keep live tests, refreshes, admission and deployment uncached. Cache deterministic downstream outputs only when the key covers their real inputs. A declaration build can depend on declarations. A bundler must also see changed runtime SQL. A build that reads rows needs data history and all other inputs, even if the schema is identical. Hash generated dependencies after generation or include the complete source inputs. Give each output a single writer. Inside one process, writes to the same destination queue. A competing local process can receive `WRITER_BUSY`. Retry after the active writer exits. The next writer discards abandoned claims left by dead processes. Coordinate writers on different machines in the build host. Avoid caching database URLs, absolute reader paths or rollout decisions.

## Landing a change

Use full immutable Git commit IDs. A local `check` sees working files. Admission reads the committed candidate, verifies its actual ordered parents before replay and compares its entire tree to the independently prepared result. A bare tree cannot pass. Run the minimum tests needed for a healthy main branch here. Reserve broad application testing for the exact candidate selected for deployment.

For an original direct update with one expected parent, continue the demo with

```sh
node "$tool" admit --parent "$base" --direct "$(git rev-parse HEAD)"
```

For a queue or a host-created squash, capture the original `base` and `source` before merging or rebasing. Store the pair and an optional stable submission `id` in the host. A host that needs the combined tree first calls `prepare({root, parent, change})`. It can make the candidate commit itself. A queue that already has a commit goes straight to `admit`.

```ts
import { admit } from 'postgres-typed-sql-migrate'

const { receipt } = await admit(
  {
    root,
    parent,
    change: { base, source },
    candidate: { merge: queueCommit },
  },
  async (revision) => {
    const expected = await revision.read('src/currency-precision.ts')
    await revision.withDatabase((db) => verifyPrecision(db.url, expected))
  }
)
```

`merge` requires parents `[parent, source]` in order. `squash` requires `[parent]` and the original change. The CLI equivalents are

```sh
pts-migrate prepare --parent "$parent" --base "$base" --source "$source" --json
pts-migrate admit --parent "$parent" --base "$base" --source "$source" --merge "$candidate"
```

Use `--squash` instead of `--merge` for a squash. The CLI and the library follow the same rules.

1. Verify the original base, source and digest. Refuse a rewritten prefix or evidence of a later shared base. Preserve the original bytes of each proposed file.
2. Merge application edits and assign the next free positions to the captured suffix. Rebuild generated files from the combined result. A normal Git text merge of two generated files cannot establish their correctness.
3. Compare PostgreSQL effects on the base, proposed, accepted and combined schemas where both histories moved. This detects competing routine definitions and changed view projections. Recheck typed and supplied positional SQL, including a query-only change racing a schema change.
4. When data writes overlap, `OVERLAPPING_DATA` identifies the table, competing SQL files and their digests. Review both effects and submit revised SQL on the current parent. The runner refuses the obsolete `fixture` option. Passing an application test cannot waive the conflict. Analysis of arbitrary SQL, dynamic calls and indirect effects is necessarily incomplete.
5. The host authorizes publication only if the parent is still current. On movement, reprepare against the new parent using the original request. An accepted request ID with a different input digest is refused. Different request IDs can legitimately submit identical SQL.

A requested callback runs only after the candidate matches. `read` returns a project-relative UTF-8 file from the candidate. Use an isolated checkout of that commit for other application code. Changes confined to the repository README and Markdown documentation can inherit an accepted parent's database result if there is no callback, custom configuration or other unresolved input. The admission receipt records `verification`, `parents`, `commit`, `tree`, `request`, `assigned` and the evidence digest. Admission never advances a ref or emits a follow-up commit.

For a simple local host, `submitLocal` takes a full **non-checked-out** branch ref and an `admit(candidate)` function which runs host checks and supplies the commit ID. It checks its parent and tree, then uses one Git transaction to compare and advance the branch and create a receipt ref. `lookup` recovers that receipt through the original request after a lost response. After repeated contention the host retries the same request. A remote authority needs its own atomic conditional update and durable receipt. A separate unconditional push would lose the comparison.

Use `submitLocal({ root, ref, change, admit })` and `lookup({ root, ref, change })`. Pass `--root packages/api` or `root` for a nested project. The receipt still identifies the whole repository tree. The Git adapter expects ordinary UTF-8 paths and regular tracked files. It rejects symlinks and submodules. Custom project modules must be self-contained or import the supplied compiler. Use a current Git with `merge-file --object-id` for concurrent edits of the same text file.

## Qualifying a release

Build the application from one selected commit. The CLI hashes the application file. The JavaScript API takes its trusted SHA-256 as `application`. A host using remote builds must also verify the association with what will actually run.

```sh
# A serial deployment from a known prior database position
pts-migrate qualify --commit "$commit" --app "$application" --out "$release" \
  --base "$deployed_commit"

# A serving application is still eligible to run
pts-migrate qualify --commit "$commit" --app "$application" --out "$rolling_release" \
  --consumer "$previous_record" --consumer-sha256 "$record_digest"
```

Supply each flag once. Use the library for multiple starts or callers. There are two independent inputs.

- `starts` covers database histories. Supply `{commit}` for a known prefix or `{writer}` for the original full archive that wrote the ledger. The corresponding CLI pair is `--writer` and `--writer-sha256`. A writer alone gives no application permission to run.
- `consumers` covers every supported application version, including workers and rollback candidates. Pass opened full or compact archives. Each caller implies a starting history. A single position can support several distinct applications.

Qualification reads committed files from Git and verifies generated files against clean replay. Each base must be an exact, nonempty prefix of the candidate's ordered SQL, including data-only changes. A consumer must identify the same repository-relative project and schema scope and reproduce its original catalog evidence. Rehearsal shares a verified prefix and revisits each supported boundary, deduplicating identical query contracts across callers. Reordering or repeating inputs leaves the result unchanged.

The builder verifies reachable SQL positions from the selected inputs. The application supplies any representative rows through [a disposable rehearsal](#testing-a-release-with-your-application). Each retained caller is checked from its supported position onward, including earlier callers on a later start. Every committed catalog must match clean replay.

- The PostgreSQL protocol parses and describes each supplied program without executing it. We compare parameter and result types, result column names and type modifiers. Catalog checks catch inserts omitting a required value without a default, including positional `VALUES`, explicit `DEFAULT`, inserts in common table expressions, and `MERGE` insert branches. An enforced `CHECK (column IS NOT NULL) NOT VALID` already constrains new writes. A trigger that supplies a value can make the check conservative. An insert from an arbitrary `SELECT` with no destination list still needs an application write test.
- Retained typed sources are compiled against changed schemas, including intermediate ones. A newly nullable result, loss of a proven row bound or a changed decoder can break a caller even when PostgreSQL can still prepare it.
- Disposable replay revalidates SQL and PL/pgSQL function definitions inside a rolled-back transaction. Exercise data-dependent branches through the application.
- Run application integration tests, representative reads and writes, worker or message replay, and large-data lock rehearsals against the selected candidate as appropriate. A successful empty replay cannot establish data safety in production.

If your compiler configuration selects standalone `operations`, retained contracts keep those paths relative to the original project root. Reanalysis checks each operation's isolation and validation requirements alongside its result contract. Unselected SQL helpers retain their original statement semantics.

Pass `programs: [{file, sql}]` for host-owned positional SQL outside typed queries. Give admission the accepted application's `retainedPrograms` separately. Host inputs should be pinned to their source versions.

### Independently installed database objects

An application may own an index or trigger on a table installed by another tool. Keep that table in the checked catalog. Put the SQL for a fresh installation in `db/environment.sql`. Use transactional SQL that reproduces the installed objects on an empty database. Environment and replay files must leave user tables empty, sequences unused and the migration ledger absent. Supply installer bookkeeping and representative rows separately in a disposable rehearsal. An ordinary project can omit this file.

```text
db/
  environment.sql
  replays/
    upgraded.sql
    upgraded/
      tuned.sql
  migrations/
    000001_index-queue.sql
```

Local development uses the fresh installation. Qualification also runs the complete history on each alternative. Here it applies `upgraded.sql` after the environment, then checks another installation with both `upgraded.sql` and `tuned.sql` in that order. Each nested file needs a parent. Use lowercase names beginning with a letter, followed by letters, digits or hyphens. Keep only transactional SQL fixtures in this directory. Each path must support the application's queries, retained callers and the same concurrent index definitions.

The archive includes these committed inputs. Select an alternative by its path from `release.replays` with `rehearse(release, { replay }, test)`. A target never receives setup or replay SQL. Its installer must already have run. The runner compares the full observed catalog at the exact ledger position. Within a reconciliation, each new observation narrows the matching paths. Missing setup, a changed trigger or an unrecognized combination stops deployment. There is no sampling of production catalog values to extend the allowed set.

An environment change affects the revision and archive independently of the application SQL keys. A project that already sealed `db/prerequisites.sql` into the first key must keep its exact bytes. That file supplies the initial environment until `db/environment.sql` supersedes it. Never introduce prerequisites into an existing history. Use `db/environment.sql` for new projects.

### Upgrading a separately installed component

Choose one completed SQL boundary. Pin the previous release, the new installer with the application build, and every retained caller. Keep the PostgreSQL minor, application migrations and project scope fixed for this change. Update the fresh installation and supported replay files in Git and qualify them independently. The previous release must be executable by this runner. When changing runners, ship the new runner with unchanged catalogs first.

```ts
const input = { root, commit, application, starts: [{ commit }] }
const draft = await qualify(input)
const checked = await rehearseUpgrade(previous, draft, {
  consumers: [previous, ...retained],
  upgrade: async ({ url, replay }) => {
    await populateInstallerMetadata(url, replay)
    await runPinnedInstaller(url)
  },
})
const build = await qualify({ ...input, consumers: checked.consumers })
```

The two functions inside the callback belong to the application. Use representative rows and the real installer. The callback receives only disposable databases. Each starts at the previous release's complete boundary, once per previous catalog. The ledger and database identity must survive unchanged. Every resulting catalog must match a separately replayed candidate. The runner checks retained programs, typed contracts and legacy exercises on upgraded and fresh paths. Add application-specific assertions for data, worker behavior and installer idempotence.

Keep the returned paths and compact records with the release. A record preserves the original release and application IDs and binds its previous evidence to the new catalog proof. Its earliest supported position is now the completed upgrade boundary. Supply these records on subsequent qualifications while those applications can still run. Keep previous archives for audit and recovery.

In production the host holds its deployment fence throughout. Verify the old release with `status` and finish any pending operation. Run the pinned external installer under its own lock. Reconcile the new release and require a complete receipt before switching traffic. After an interruption, verify the completed state or recover the external installer with its documented procedure. An unknown intermediate catalog remains blocked. A rollback to a retained application keeps the upgraded database.

### Testing a release with your application

```ts
import { qualify, rehearse } from 'postgres-typed-sql-migrate'

const build = await qualify({
  root,
  commit,
  application,
  starts: [{ commit: deployedBase }],
  consumers,
})
await rehearse(build, {}, testFreshInstall)
const from = build.starts.find((s) => s.commits.includes(deployedBase))
if (!from) throw new Error('Required starting database is missing')
await rehearse(
  build,
  {
    from,
    populate: seedPastOrders,
    atBoundary: testOldWriters,
  },
  verifyUpgradedOrders
)
await store.put(build.sha256, build.bytes)
```

A start must be the actual object from this build or opened release. Its `commits`, `writers` and `consumers` identify the evidence for that position. A missing lookup passed as `from: undefined` fails. `populate` needs a start. It seeds one disposable database before the runner checks that boundary again. `atBoundary` receives a separate clone at the chosen start and each following commit. Its writes cannot leak into the upgrade. With a fresh install the first observed boundary is the first committed step. Omit the callback to avoid intermediate clones.

The final callback gets `{url, position, file, release, queries, sql}`. The optional in-memory reader is available only when the builder has matching compiled SQL. A reopened archive carries the verified queries. Close all clients in each callback. Test representative data, roles, triggers, worker retries and application invariants on the chosen candidate. Boundary clones do not cover partially committed backfills or transient index states. The host withholds selection until its tests pass.

### What to retain

`qualify` produces a `Build`. Store its bytes and pin the digest independently in the trusted release record. The CLI writes a new archive, allows an identical retry and refuses to replace different bytes. Keep full releases and matching runners for resumable operations, retained writer proofs, audits, recovery and outstanding cleanup.

For callers use `await retain(build)` or

```sh
pts-migrate retain "$release" --sha256 "$digest" --out "$record" --json
```

The compact file has its own `sha256`. Its `release` is the original release digest. Store both. A qualified release lists the records it used under `consumers` with their original IDs and compact `evidence` digests. Retain those compact bytes by digest even if qualification used a full release. Requalification needs them. Compact contracts include query SQL and can include older checks. Treat them as trusted application artifacts. Retire records only when the app, queues, rollback policy and recovery requirements allow it.

## Reconciling a target

Use a dedicated direct session, a trusted database owner and a protected rollout job. Reserve `_pts_migrate` for the runner. The target role needs access to `pg_control_system()` for identity and the privileges required by the SQL. A session-pooling proxy must preserve one backend for the entire operation. Only the deployment job should be able to make schema changes.

```sh
# Provision once in a trusted environment with PTS_MIGRATE_URL set
pts-migrate inspect --json

# Deploy with the independently pinned target key and release digest
export PTS_MIGRATE_ROLLOUT="$absolute_observer_path"
pts-migrate status "$release" --sha256 "$digest" --target "$expected_target"
pts-migrate apply  "$release" --sha256 "$digest" --target "$expected_target"
```

The observer executable receives one argument, the target key. Each call must return JSON with `selected` and `consumers`. The JavaScript equivalent is

```ts
import { openArchive, apply } from 'postgres-typed-sql-migrate'

const release = await openArchive(expectedDigest, await store.get(expectedDigest))
if (release.kind !== 'release') throw new Error('Selection requires a current full release')
const target = {
  key: provisionedKey,
  url: directSessionURL,
  async observe() {
    const { selected, consumers } = await controller.readRollout(provisionedKey)
    return { selected, consumers }
  },
}
const result = await apply(target, release)
```

`openArchive` copies bytes and checks them against the independently selected digest. A current full archive has `kind: 'release'`. Historical runners produce `'historical'`. Compact evidence has `'consumer'`. Only the current full release can deploy. Copied objects and JSON round trips lose their verification. A freshly computed hash of an untrusted download cannot establish which release was authorized.

Hold the host's rollout lock throughout. `selected` is `{generation, release, application}`, with a positive, monotonically increasing integer and the selected release and application SHA-256 digests. Read it from the authority that actually selected the deployment. `null` permits advisory inspection only. `consumers` lists original release digests of every running, paused, resumable or rollback application, including workers. An empty list is valid only when the host has established there are none. A rollback can put an older binary under a newer routing selection. Account for both.

The runner rechecks eligibility under its database lock and between effects. A changed generation, incompatible caller or unavailable observation blocks further work. A host that fabricates a matching observation or allows traffic to change outside its lock defeats this guarantee. Keep live authority out of build caches. A serial deploy job can use a pinned release record and an authoritative inventory. No extra controller table is required.

`status` exits 0 when complete, 2 when pending and 1 on refusal or error. Handle exit 2 explicitly in scripts using `set -e`. Never derive the expected target from the same unchecked connection immediately before applying. The key includes the PostgreSQL system identifier, database name and OID, and role. Physical copies can share these values. The host still selects and authenticates its environment. PostgreSQL's exact `server_version_num` must match qualification.

`status(target, release)` is advisory. It needs a caller inventory and can inspect a prospective release before selection. A previous status grants no authority to mutate. `apply(target, release)` runs its own decision and returns a completion receipt with the files it applied.

| `status` kind | Meaning                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `initialize`  | An empty target needs its ledger. Use explicit adoption for an existing schema.                   |
| `bind`        | Record the project and schema scope of an older installation. There may be zero remaining files.  |
| `apply`       | Run the missing suffix.                                                                           |
| `recover`     | Inspect `attempt.kind`, `position` and `writer`. Only `backfill-default` has a `processed` count. |
| `complete`    | The final database boundary is verified. Traffic is a separate decision.                          |

The runner takes one session advisory lock per database. Contenders wait outside PostgreSQL between attempts so they hold no snapshot blocking a concurrent index. Under the lock the runner rereads every ledger row, verifies the project and schema scope, compares the catalog and applies only missing files. An existing prefix must be a rehearsed position or a resumption of the same release. This includes application-only updates. A newer completed history stops a stale runner. An unfinished concurrent index or backfill stays bound to its original release, including across the minor update described below. The default lock wait is 30 seconds, with 5-second SQL lock and 5-minute statement timeouts.

### Inspection and recovery

Use `inspect(url)` or `inspect(dedicatedClient)` to read identity and installation on the same session. A caller-provided client stays open. For a fresh target, pin the identity independently of deployment. Keep the original SQL, ledger and archive when moving between package versions.

On connection loss, reconnect with the same target and artifact. `status` reports committed progress. `apply` reconciles what PostgreSQL actually recorded. A wrong digest, divergent history, unknown start, changed catalog, unfinished conflicting operation or failed assertion holds deployment. Never edit the ledger to manufacture success. PostgreSQL facts cover relations, columns, defaults, order, constraints, views, indexes, sequences, routines, triggers, policies, enums, domains and selected extension metadata. They do not cover every server setting, role, grant, data value or external effect.

**PostgreSQL minor updates.** Finish pending work before planned upgrades. To recover after a provider update, run the original runner build against the exact new PostgreSQL 18 minor. Reopen the original full release and use `requalify({root, release, resolve})`. The resolver accepts a pinned SHA-256 and returns the corresponding bytes for writer archives and compact caller evidence. The CLI reads them from files named by digest.

```sh
pts-migrate requalify "$original" --sha256 "$digest" \
  --evidence-dir "$records" --out "$requalified"
```

The builder reconstructs the original committed inputs and compares every qualified boundary. Only the server version and explicit recovery lineage can change. An application from a verified earlier minor can remain in the inventory at its complete boundary. An unfinished upgrade cannot use that permission. Keep both full releases. Rerun the host's required tests, select the new archive and open it with its own pin. Ordinary qualification, an updated runner or a newly chosen application cannot take over a pending attempt. A valid matching native index can be reconciled without rebuilding it. An invalid index requires deliberate repair.

### Switching traffic

`apply` changes the database only. Call `activate(target, release, controller)` under the rollout fence. The adapter must atomically compare the complete selection and switch at the router in `activateIfSelected(request)`. `serving()` returns the actual `{generation, release, application}` or `undefined`. The package holds the database lock through final checks and handoff, refuses older generations and observes actual serving state after a lost response. Keep the callback short.

Pass a retained full release or compact record as the fourth argument and a new generation for an application-only rollback. The current release must have rehearsed that artifact and its checks must still pass. Database history stays forward-only. The host owns active and queued consumer inventory, rollout selection, rollback eligibility, multi-target coordination and retirement. Avoid treating an old ledger row as proof of which workers are currently running.

## SQL execution and cleanup

**Ordinary SQL.** One file is one transaction with its completion row. PostgreSQL refuses commands that cannot be used in that block. The runner never falls back to executing a failed file outside the transaction. Use ordinary raw SQL for transactional data fixes.

Use `ANALYZE` after loading a staging table if later statements need fresh planner statistics. The runner rejects `VACUUM` and `VACUUM ANALYZE` because PostgreSQL requires them to run outside a transaction.

For a retained release from an earlier runner, its checks still apply from its starting position onwards. The executor flushes deferred constraints, switches the transaction to read-only and checks the pending changes before commit. A failed check rolls back that file. A retry reuses earlier commits. These checks also run on reconciliation.

A standalone concurrent index can already exist when a check fails. Its attempt remains available for inspection. A backfill checks retained invariants before committing each batch. Sequence counters, external effects and nontransactional user-defined functions do not gain transactional semantics through this package.

**Concurrent indexes.** Use one named `CREATE INDEX CONCURRENTLY` or `CREATE UNIQUE INDEX CONCURRENTLY` alone, without `IF NOT EXISTS`. A committed claim precedes the command. On restart the same release may resume a missing index or accept a valid, ready and live one with the expected table and exact PostgreSQL definition. A different or invalid object requires inspection and repair. No object is automatically dropped. After repair, retry the same artifact.

**Large default fills.** For ordinary tables without inheritance or row-level security, use separate files for write protection, filling, and validation. The project can space them across releases.

```sql
-- 000002_protect.sql
ALTER TABLE course_lesson_tags ADD COLUMN position integer;
ALTER TABLE course_lesson_tags ALTER COLUMN position SET DEFAULT 0;
ALTER TABLE course_lesson_tags ADD CONSTRAINT position_present
  CHECK (position IS NOT NULL) NOT VALID;
```

```sql
-- 000003_fill.sql
CALL _pts_migrate.backfill_default('public', 'course_lesson_tags', 'position');
```

```sql
-- 000004_validate.sql
ALTER TABLE course_lesson_tags VALIDATE CONSTRAINT position_present;
ALTER TABLE course_lesson_tags ALTER COLUMN position SET NOT NULL;
```

The procedure requires a default and an enforced check. It fills up to 1,000 nulls per transaction. A committed progress count survives interruption. New writes must satisfy the check, including unrelated updates of an old row. Verify that behavior against older writers before landing. Enforce stricter types only after validation. Other bulk transformations still need an application-specific job or a suitable ordinary transaction.

**Deferred cleanup.** Keep incompatible removal SQL out of main until it can ship. `cleanup` replays the worktree and `cleanup --target <key>` examines a target database. Suggestions include unvalidated checks, foreign keys and invalid indexes. An in-progress required index belongs to deployment recovery. A suggestion grants no deletion authority.

Store known follow-up work with the owning application. Include the change identity, owner, reason, observed subject, intended outcome and target keys. For a catalog suggestion, use its `subject`. For a known temporary bridge, capture the exact definition on a reconciled release with `await inspectCleanup({target, release, subject: {kind: 'trigger', path: ['public','items','old_writer']}})`. This reads the named object without treating every trigger as a cleanup candidate.

Supply one `{target, release}` per deployment. `reconcileCleanup(task, deployments)` returns a stable key and a phase. Without a cleanup release it verifies that the original subject still exists before reporting it for review. After acceptance supply `task.release` and the corresponding deployment artifacts. The task stays blocked until every target agrees and the original constraint is validated or the object is absent. If a later release goes straight to a target, pass the accepted cleanup artifact as the third argument. The tool checks its trusted digest, exact history prefix, database project and catalog at the corresponding boundary. It then verifies the live outcome under the target lock. A reintroduced object can reopen the task. Recheck consumer and rollback safety with the owning controller before submitting the ordinary cleanup migration. The package neither schedules jobs nor creates commits.

## Adopting a populated database

Start with one reviewed SQL migration that builds the current application schema from an empty database. The old tool finishes any pending work. Establish separately that required backfills have completed. Stop that runner and fence competing writers for the cutover. Keep a recoverable backup. Use a trusted, plain PostgreSQL 18 schema dump from an isolated copy. An application can also author the first migration directly.

```sh
pg_dump --schema-only --no-owner --no-acl --no-tablespaces \
  --dbname "$copy_url" --file "$dump"
pts-migrate baseline "$dump"
```

`baseline` creates `db/migrations/000001_baseline.sql` only in an empty migration history. It removes the paired psql framing, scopes restore settings to the transaction and leaves the runner's deadlines in force. Review the SQL before executing it. A dump can contain executable code. Handle extensions, grants, ownership and any application-specific prerequisites explicitly. A former migration table in a managed schema is an ordinary table in this comparison. Its rows stay in place and play no role in adoption.

Keep step one schema-only. Put required data in step two as ordinary transactional SQL. Reconcile meaningful existing values, reject conflicts and use constraints to enforce durable relationships. Both files, the resulting `db/schema.sql` and the current application can land together.

```sh
pts-migrate refresh
pts-migrate check
# Review and commit the SQL, schema and generated files together.
# Build the application from that commit.
pts-migrate qualify --commit "$commit" --app "$application" --out "$release"
```

Use the same trusted artifact and digest on both paths. Rehearse the actual conversion before cutover. Supply `PTS_MIGRATE_URL`, the independently provisioned target key and the [host rollout observer](#reconciling-a-target).

For an **existing** database, record the verified schema, then apply any remaining steps.

```sh
result=0
pts-migrate adopt "$release" --sha256 "$digest" --target "$existing_target" || result=$?
case "$result" in
  0|2) pts-migrate apply "$release" --sha256 "$digest" --target "$existing_target" ;;
  *) exit "$result" ;;
esac
```

For a **fresh** database, run the whole history.

```sh
pts-migrate apply "$release" --sha256 "$digest" --target "$fresh_target"
```

`adopt` records only the first transactional step and its catalog boundary. It never runs the baseline SQL against customer data. The release must change the catalog at step one. On clean replay, PostgreSQL checks for rows in application tables, including partition leaves, populated materialized views, changed sequences and large objects immediately after the first commit. The runner also rejects direct data changes, including an update that matched no rows. If step one fails this test, adoption returns `BASELINE_DATA` even with passing assertions. Ordinary `apply` still supports seeded SQL. For an existing native ledger keep the original files and use `apply`.

These checks cannot infer the intent of arbitrary procedural code or prove an old correction ran. Keep data work out of the baseline. Explicitly verify installation-specific grants and other prerequisites outside the catalog comparison. Put one-time verification in the conversion transaction.

Under the database lock, adoption verifies the target, exact PostgreSQL version and first catalog. Its repeatable-read transaction records position one and runs checks due there. Failure rolls back that record. If the reply is lost, retry with the identical artifact while still at that boundary. A retry returns `created: false`. A different origin, advanced ledger or pending operation prevents re-adoption.

If more steps are pending, the receipt lists `remaining`, returns `kind: 'apply'` and the CLI exits with 2. Use `apply` with that same archive. Current application query verification runs at the final boundary. Require a complete status before switching traffic.

### Upgrading a beta.3 installation

Finish any previous enrollment and pending deployment with its original beta.3 archive and runner. Preserve the original native SQL files, ledger and receipt. Do not adopt again. Beta.4 removed the `legacy` and `enroll` commands, historical inventory adapters and `enrollment` qualification option. It still checks recorded beta.3 enrollment evidence.

For the first upgrade, open the full beta.3 archive that wrote the last applied migration and pass it in `starts: [{writer}]`. Include the applications still supported in `consumers`. The new runner can read a beta.3 release as evidence. To deploy, qualify a new release with the new runner. Use `apply` even for an application-only release to bind the project and schema scope once. `status` reports pending binding work and leaves the target untouched. Subsequent deployments can use a committed base independently of the old writer.

### Application schema boundaries

The default catalog covers all non-system schemas except the runner's own ledger. A builder can explicitly name independently managed schemas with `externalSchemas` or `--external-schemas jobs,platform`. Exclude those schemas when taking the baseline dump. The list is frozen in the artifact, retained releases must agree, and no application migration may leave any of those schemas in its clean replay. Changes inside those namespaces do not cause deployment drift. All other namespaces, including `public`, stay checked. This scopes catalog comparison. Use database grants to separate administrative authority and exercise cross-schema integrations independently. A database-wide cleanup inspection still reports observations from the whole database. Qualification inherits the scope from retained evidence if omitted. All supplied releases must agree. For a database-only base, supply the approved scope through the host. An existing binding refuses scope changes.

For infrastructure in a shared schema, use the narrower options. `externalExtensions` (CLI `--external-extensions`) lists independent extensions by name. The runner identifies members through PostgreSQL extension dependencies. `externalRoutines` (CLI `--external-routines`) lists SHA-256 digests of UTF-8 `pg_get_functiondef` output for independent functions and procedures. An exact match must also be owned by a different role. Both options are target-only exclusions, so absence is permitted. Never use them for required dependencies. Qualification refuses to create the reserved objects. Lists are unique, order independent, and bound to the project and retained evidence.

See [the installed package exercise](https://github.com/fli/postgres-typed-sql/blob/main/tools/workspace/installed-migrate.mjs) and [runtime evidence](https://github.com/fli/postgres-typed-sql/blob/main/docs/runtime-evidence.md) for working examples of the host and target APIs.
