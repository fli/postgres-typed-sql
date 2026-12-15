# PostgreSQL migrations

Write SQL in `db/migrations`. PostgreSQL builds the worktree database and renders `db/schema.sql`. The compiler checks the same revision that local code uses. The submission host fixes the order on main. Each deployed database records its own progress. To switch tools on an existing installation, [start with a verified baseline](#adopting-a-populated-database).

Install the matching pair in your project with pnpm or npm. Keep the compiler in dependencies if your application imports its runtime. Check in the lockfile so other contributors and CI use the same versions.

```sh
pnpm add --save-exact postgres-typed-sql@0.1.0-beta.39
pnpm add --save-dev --save-exact postgres-typed-sql-migrate@0.1.0-beta.6
pnpm exec pts-migrate --help
```

With npm, run

```sh
npm install --save-exact postgres-typed-sql@0.1.0-beta.39
npm install --save-dev --save-exact postgres-typed-sql-migrate@0.1.0-beta.6
npx pts-migrate --help
```

The migration tool requires the exact compiler version above. A package manager's release age policy can select an older compiler and only warn about the mismatch. Keep both pins and review the lockfile and any workspace policy changes. The CLI checks the compiler and reader resolved by Node before starting PostgreSQL or opening a target connection. Applications using only the public compiler have no dependency on this package.

[Beta.4](https://github.com/fli/postgres-typed-sql/tree/60ac8dd640accf1cfc1dcc6a32abe6a69889ce54/packages/migrate) requires a separate single-step adoption release. Starting with beta.5, adoption requires a schema-only first step and supports a pending suffix in the same release. If upgrading from beta.3, [read the transition instructions](#upgrading-a-beta3-installation) before changing runners.

### Moving to beta.6

- Author ordered SQL under `db/migrations` and commit generated `db/schema.sql`. Keep `pts-migrate check` in CI. It still checks the accepted prefix, generated files, queries and routines.
- Move `db/checks`, `db/exercises` and `db/upgrade` inputs to your application suite. Nonempty retired directories produce `REMOVED_INPUT`. Use PostgreSQL constraints for lasting integrity and raise an exception in the migration transaction for a failed conversion. Test schema policy on the completed candidate.
- Keep old releases immutable. Their checks remain active until retirement and their exercises still run on private clones. Finish interrupted work with its original runner and archive. Requalify a new release with the retained evidence.
- Replace admission fixtures with a revised proposal against the new parent. Supply a [live caller inventory](#reconciling-a-target) for every shared deployment, including serial jobs.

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
node "$tool" dev -- node -e 'console.log(process.env.PTS_MIGRATE_REVISION)'
git add db colour.typed.sql
git commit -qm 'Introduce lesson tags'
```

Each command accepts `--root <directory>` and `--json` before any `--` separator. Options pointing at individual files, such as `--reader`, `--request` or `--out`, are relative to the invoking process. To run from the workspace use `pnpm migrate history --root /path/to/app`. In an installed consumer the command is `pts-migrate`.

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

Default discovery includes `*.typed.sql`. The built-in compiler configuration uses `db/schema.sql` with deterministic caching. A project can instead supply `postgres-typed-sql.config.mjs` with `cache.deterministic` enabled, the same root and exactly that schema. Keep projections in the project. The default mode produces in-memory modules. Existing `*.typed-sql.ts` or `postgres-typed-sql.types.ts` files select checked-in generation automatically. Hosts can require those outputs from the first build with `{ generatedFiles: true }`. Use the default types destination in this mode. Reserve those filenames for the generator.

`dev -- <program> [args...]` runs the process once with a private socket, `DATABASE_URL`, connection defaults for libpq, `PTS_MIGRATE_REVISION` and `PTS_MIGRATE_READER`. The last is JSON containing the verified reader receipt, or `null` without a project. The private socket URL overrides remote SSL and session options from the parent shell. The child receives no `PTS_MIGRATE_URL` or inherited `PG*` connection settings. `refresh --reader /tmp/queries.pts` exports a reader separately. A receipt and its digest belong to the selected revision.

For a watch server, have the existing watcher call the session on changes. No additional filesystem watcher is required.

```ts
import { openPreview } from 'postgres-typed-sql-migrate'

const session = await openPreview(projectRoot)
try {
  await session.refresh()
  const selected = await session.select()
  await runChecks({
    databaseUrl: selected.url,
    reader: selected.compilation?.prepared,
    revision: selected.revision,
  })
} finally {
  await session.close()
}
```

Keep the session open between updates. It retains up to two private PostgreSQL templates, each built by a complete SQL replay. On a refresh it picks the longest exact prefix, runs only the missing SQL, or rebuilds from a clean database if no prefix matches. This also works when editing or withdrawing a draft. A failed query or assertion prevents selection while the completed SQL may be reused for the next check. Each published selection gets a new clone, so application writes never become the next template. Refresh supersedes earlier work and retires the previous clone. A failed refresh, changed input, altered generated file, missing ledger entry or catalog drift prevents selection. A previously opened immutable reader remains usable for its own revision. Use `select()` again before handing a result to a new build. A one-shot child stays on its selected revision until restarted.

The template and application clone share one disposable PostgreSQL cluster. Use trusted project SQL and config in an isolated job without deployment credentials. This tool runs real SQL and JavaScript. It does not sandbox them.

## Landing a serialized change

If the host already serializes updates, run `pts-migrate check --base "$accepted_parent"` on the exact clean candidate. This adds an immutable prefix check against the accepted Git commit, including data-only migrations whose schema is unchanged. The host must still compare that parent when publishing the candidate. Plain `check` has no basis for deciding what has landed. Use the contribution path below when the original proposals must be combined on a moving head.

## Landing with concurrent contributors

Capture the original base **before** a rebase or an ordinary merge can combine two drafts with the same name. Keep the request and its ID in the host's durable submission record. For the local example, `base` still names the accepted commit.

```sh
work="$(mktemp -d)"
node "$tool" capture --base "$base" --out "$work/request.json"
node "$tool" prepare --request "$work/request.json" --head "$base" --json > "$work/candidate.json"
tree="$(node -p "require('$work/candidate.json').tree")"
node "$tool" admit --request "$work/request.json" --head "$base" --candidate "$tree"
```

In an integration service, resolve `--head` to the latest accepted parent. `prepare` uses a temporary directory and private Git index. It writes blobs and trees to the object database. It never commits, changes the current checkout or advances the branch. `admit` repeats preparation and requires the exact proposed tree. For a candidate commit it also requires exactly the checked parent.

1. Verify the original base, source and digest. Refuse a rewritten prefix or evidence of a later shared base. Preserve the original bytes of each proposed file.
2. Merge application edits and assign the next free positions to the captured suffix. Rebuild generated files from the combined result. A normal Git text merge of two generated files cannot establish their correctness.
3. Compare PostgreSQL effects on the base, proposed, accepted and combined schemas where both histories moved. This detects competing routine definitions and changed view projections. Recheck typed and supplied positional SQL, including a query-only change racing a schema change.
4. When data writes overlap, `OVERLAPPING_DATA` identifies the table, competing SQL files and their digests. Review both effects and submit revised SQL on the current parent. The runner refuses the obsolete `fixture` option. Passing an application test cannot waive the conflict. Analysis of arbitrary SQL, dynamic calls and indirect effects is necessarily incomplete.
5. The host authorizes publication only if the parent is still current. On movement, reprepare against the new parent using the original request. An accepted request ID with a different input digest is refused. Different request IDs can legitimately submit identical SQL.

For a simple local host, `submitLocal` takes a full **non-checked-out** branch ref and an `admit(candidate)` function which runs host checks and supplies the commit ID. It checks its parent and tree, then uses one Git transaction to compare and advance the branch and create a receipt ref. `lookup` recovers that receipt through the original request after a lost response. After repeated contention the host retries the same request. A remote authority needs its own atomic conditional update and durable receipt. A separate unconditional push would lose the comparison.

Keep PR policy with the host. Reversible changes can take the direct path. Documentation confined to `README.md` and `docs/**/*.md` can inherit the parent's database result. Other edits take the checked path. CI has read-only repository permissions and never pushes generated corrections. Run the larger upgrade suite on the exact release selected after landing. The integration service can coalesce deployments independently of the order in which submissions land.

Use `--root packages/api` or pass that directory as the first API argument when the project lives inside a larger Git repository. The database inputs then live under `packages/api/db`. Capture, preparation, receipt lookup and qualification bind the repository-relative directory. The admitted tree and the frozen commit still include the entire repository. Changes from other packages merge normally. A submission spanning different `db/migrations` roots is refused. Check independent databases separately. Include external SQL consumers through the host API.

The Git adapter expects ordinary UTF-8 paths and regular tracked files. It rejects symlinks and submodules. Custom project modules must be self-contained or import the supplied compiler. Use a current Git with `merge-file --object-id` for concurrent edits of the same text file.

## Qualifying a release

Build the application from the selected commit. Store the archive outside the source tree. These examples assume the builder supplies the shell variables. Choose inputs based on two independent questions.

| What can be present at deployment?                                                 | What to supply                                                                                                                        |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Only an empty database                                                             | No previous input. Clean replay always runs.                                                                                          |
| An existing database, with all previous applications drained and unable to restart | `--base "$deployed_commit"` for its committed SQL prefix.                                                                             |
| A running worker, client or rollback application                                   | `--from "$record" --from-sha256 "$record_digest"` for its consumer record or full release. This also rehearses its database position. |
| Additional database positions or callers                                           | Combine `base` and `from`. Use the API for lists, including restored backups and applications that share one database position.       |

```sh
# Serial deployment after the old application has stopped.
pts-migrate qualify --at "$commit" --app "$application" --out "$release" \
  --base "$deployed_commit"

# Rolling deployment with one earlier application still supported.
pts-migrate qualify --at "$commit" --app "$application" --out "$rolling_release" \
  --from "$record" --from-sha256 "$record_digest"
```

The API accepts `qualify(root, { ref, application, base: [commitA, commitB], from: [web, worker], programs })`. Supply the SHA-256 of the application file as `application`. The CLI computes it from the file. The host establishes which build produced it. Include positional SQL outside typed sources as `programs: [{ file: 'schedule-worker', sql: 'SELECT id FROM tags WHERE id = $1' }]`. During admission use `retainedPrograms` for the current head's callers. The tool cannot discover dynamically assembled queries on its own.

Qualification reads committed files from Git and verifies generated files against clean replay. Each base must be an exact, nonempty prefix of the candidate's ordered SQL, including data-only changes. A consumer must identify the same repository-relative project and schema scope and reproduce its original catalog evidence. Rehearsal shares a verified prefix and revisits each supported boundary, deduplicating identical query contracts across callers. Reordering or repeating inputs leaves the result unchanged.

The builder verifies reachable SQL positions from the selected inputs. The application supplies any representative rows through [a disposable rehearsal](#testing-a-release-with-your-application). Each retained caller is checked from its supported position onward, including earlier callers on a later start. Every committed catalog must match clean replay.

- The PostgreSQL protocol parses and describes each supplied program without executing it. We compare parameter and result types, result column names and type modifiers. Catalog checks catch inserts omitting a required value without a default, including positional `VALUES`, explicit `DEFAULT`, inserts in common table expressions, and `MERGE` insert branches. An enforced `CHECK (column IS NOT NULL) NOT VALID` already constrains new writes. A trigger that supplies a value can make the check conservative. An insert from an arbitrary `SELECT` with no destination list still needs an application write test.
- Retained typed sources are compiled against changed schemas, including intermediate ones. A newly nullable result, loss of a proven row bound or a changed decoder can break a caller even when PostgreSQL can still prepare it.
- Disposable replay revalidates SQL and PL/pgSQL function definitions inside a rolled-back transaction. Exercise data-dependent branches through the application.
- Run application integration tests, representative reads and writes, worker or message replay, and large-data lock rehearsals against the selected candidate as appropriate. A successful empty replay cannot establish data safety in production.

### Testing a release with your application

A removed trigger can leave a sale insert valid while it silently stops producing receipts. Run the old application's actual tests, including the receipt assertion, against the candidate. Select the tests or binaries by their retained release identity. Keep the candidate's tests separate.

```ts
import { withRehearsal } from 'postgres-typed-sql-migrate'

// The host supplies the qualified artifacts and the application test functions.
await withRehearsal({ to: candidate }, async ({ url }) => testFreshInstall(url))

await withRehearsal(
  {
    from: deployed,
    to: candidate,
    populate: async ({ url }) => loadRepresentativeRows(url),
    atBoundary: async ({ url, position }) => testDeployedApp(url, position),
  },
  async ({ url }) => testCandidateApp(url)
)
```

`to` must be a full release for this runner. The local PostgreSQL version must match. `from` accepts a retained full release or compact record verified against `to`, a position qualified as a database base, or position 1 for a schema-only baseline. Omit it for a fresh install. `populate` requires an explicit start. Close setup connections before returning. The runner verifies the catalog again before advancing.

`atBoundary` receives an independent writable clone at the selected start and after each subsequent committed file. A fresh install begins observations after file one. All callbacks receive `{ url, position, file, release }`. The final callback sees the populated upgrade without any test writes from the clones. Its return value becomes the result. An exception fails the rehearsal. The private cluster is torn down on success and failure.

The final-only path avoids intermediate clones. These are committed file positions, excluding transient index build states and partial backfill batches. Exercise interruptions and actual runtime permissions separately. Isolate external services and run trusted application code only. The private PostgreSQL cluster isolates databases and does not sandbox arbitrary test code.

Run these tests against the exact candidate selected for deployment, for each populated starting scenario and the applications still eligible to run. The deployment host owns the test result and must select it together with that release. A rehearsal cannot authorize a new database starting position.

### What to retain

The artifact contains ordered SQL, catalog evidence, query contracts and the evidence for each retained release. It binds the Git commit and tree, application digest, schema, revision, server version, supported starts and runner build. Protect it as source code. Store the SHA-256 returned by the trusted builder separately. A digest attached by the sender of arbitrary bytes cannot authenticate those bytes. `describeRelease` reads the manifest without executing its SQL.

For a rolling deployment, the builder can keep a smaller record for each application that might still run.

```sh
pts-migrate retain "$release" --sha256 "$digest" --out "$record" --json
```

Store the returned `sha256` with the trusted release record. This digest belongs to the compact file. In the consuming release, `describeRelease().starts` exposes it as `evidence` alongside the original release and application IDs. `await retain(artifact)` produces the same bytes. The file carries the original application and release IDs, project, catalog proof digest, SQL history digest and position, typed contracts, native programs and any checks and writer exercises from older runners. For typed consumers, it keeps the source needed to recompile, a digest of the required result and parameter types and decoding rules, row bounds and nullability. It omits migration bodies, full compiler descriptors and prior releases. Treat it as trusted source. A compact file works for qualification and application rollback. Only a full release can deploy.

Keep the full archive and matching runner for any deployment that may need to resume. Also retain a full release when required for outstanding cleanup verification, audit or recovery. Keep application binaries separately for rollback. Retire compatibility records once those applications cannot run or resume. Git and the target ledger provide the migration history. There is no chain of earlier release archives to reconstruct.

### Reconciling a target

Use a dedicated direct session, a trusted database owner and a protected rollout job. Reserve `_pts_migrate` for the runner. The target role needs access to `pg_control_system()` for identity and the privileges required by the SQL. A session-pooling proxy must preserve one backend for the entire operation. Only the deployment job should be able to make schema changes.

```sh
# Provisioning only, with PTS_MIGRATE_URL supplied to this job.
pts-migrate target --json

# The trusted host supplies an absolute path to its inventory executable.
export PTS_MIGRATE_CONSUMERS="$inventory_program"
# Deployment uses the preselected target key and independently retained digest.
pts-migrate status "$release" --sha256 "$digest" --target "$expected_target"
pts-migrate apply  "$release" --sha256 "$digest" --target "$expected_target"
```

`status` exits 0 when complete, 2 when pending and 1 on refusal or error. Handle exit 2 explicitly in scripts using `set -e`. Never derive the expected target from the same unchecked connection immediately before applying. The key includes the PostgreSQL system identifier, database name and OID, and role. Physical copies can share these values. The host still selects and authenticates its environment. PostgreSQL's exact `server_version_num` must match qualification.

The runner takes one session advisory lock per database. Contenders wait outside PostgreSQL between attempts so they hold no snapshot blocking a concurrent index. Under the lock the runner rereads every ledger row, verifies the project and schema scope, compares the catalog and applies only missing files. An existing prefix must be a rehearsed position or a resumption of the same release. This includes application-only updates. A newer completed history stops a stale runner. An unfinished concurrent index or backfill stays bound to its original release, including across the minor update described below. The default lock wait is 30 seconds, with 5-second SQL lock and 5-minute statement timeouts.

For shared databases the deployment host must keep its rollout lock through the operation, including during serial deployments. The CLI calls `PTS_MIGRATE_CONSUMERS` directly with one argument, the target key. The program has ten seconds to return a JSON array of original release digests on stdout. The API accepts the same observation as a function. Missing, malformed or unavailable inventory is an error. Return an empty array only after establishing that no older application, worker, retry or fallback can run. A Git base establishes a database position only.

```ts
const deployment = {
  url,
  target,
  artifact,
  consumers: async () => controller.runningAndResumableReleaseIds(),
}
await apply(deployment)
await activate(deployment, generation, controller)
```

Return the original release IDs for the applications that can run, including old workers, delayed retries and rollback binaries. Include records for the current routing selection and its serving application. Use the original consumer release ID even if the router serves an earlier binary under a newer selection. The runner checks the inventory under its lock at entry before each subsequent step and after the last commit. An unknown caller or one unsupported at the current position holds the operation. The database lock cannot prevent the host from starting another process. Keep new workers out until their position is ready. The host must serialize every change to this inventory with the rollout.

### Inspection and recovery

- `inspectTarget(urlOrClient)` returns the current database and role, exact server version and target key. A connected `pg.Client` lets a controller check its own locked session without duplicating the identity calculation.
- `inspectInstallation(urlOrClient)` reports ledger presence, project binding, scope digest, applied count, origin, last writer and any in-progress attempt. This is a read-only observation. Reconcile under the deployment lock before acting.
- `releaseQueries(artifact)` returns a frozen list of `{ file, sql, signature }` from a verified full or compact archive. Use it for application role tests without scraping generated TypeScript. Successful preparation alone cannot prove runtime permissions or effects.
- `status` reports `pending` with `required` set to `initialize`, `bind`, `apply` or `recover`. A target can have zero remaining files and still need metadata. Run `apply` before switching traffic. Activation and cleanup require a complete target.
- `MigrationError.details` and CLI `--json` include structured evidence when available. Drift reports identify the position, expected and actual digests and up to 100 changed, missing or unexpected facts with the total count. Definitions and customer rows are omitted. Query failures identify the affected file, release IDs and boundary when known.

**PostgreSQL minor updates.** Finish pending operations before a planned upgrade. After a provider update, qualify on the exact new server version. Completed deployments still need a rehearsed start. Include all retained callers and investigate any difference in the catalog.

If an update interrupts a release, keep the same runner build, Git tree, application, base positions, schema scope and retained inputs. Requalify them on the new minor and use the new archive and its digest for `status` and `apply`. The runner can recognize an unfinished prefix, index or backfill only when substituting an earlier PostgreSQL 18 version number in the new archive exactly reproduces the stored writer digest. This never admits an older archive on a newer server. Existing ledger rows retain their writer. Remaining work records the new release. The running caller inventory still uses original release IDs. A different runner build, different proof or unrecognized attempt needs investigation. Never edit the ledger to force a retry.

On connection loss, reconnect with the same target and artifact. `status` reports committed progress. `apply` reconciles what PostgreSQL actually recorded. A wrong digest, divergent history, unknown start, changed catalog, unfinished conflicting operation or failed assertion holds deployment. Never edit the ledger to manufacture success. PostgreSQL facts cover relations, columns, defaults, order, constraints, views, indexes, sequences, routines, triggers, policies, enums, domains and selected extension metadata. They do not cover every server setting, role, grant, data value or external effect.

### Switching traffic

`apply` changes the database only. Call `activate(deployment, generation, controller)` when the release service is ready to switch. The adapter must atomically compare the entire selected generation, release digest and application digest at the routing authority in `activateIfSelected`. `serving()` must observe what the router actually serves. The package holds the database lock through the final checks and handoff, refuses older generations and rereads serving state after a lost response. Keep that callback short.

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

Store known follow-up work with the owning application. Include the change identity, owner, reason, observed subject, intended outcome and target keys. For a catalog suggestion, use its `subject`. For a known temporary bridge, capture the exact definition on a reconciled release with `await cleanupSubject(deployment, 'trigger', 'public', 'items', 'old_writer')`. This reads the named object without treating every trigger as a cleanup candidate.

`reconcileCleanup(task, deployments)` returns a stable key and a phase. Without a cleanup release it verifies that the original subject still exists before reporting it for review. After acceptance supply `task.release` and the corresponding deployment artifacts. The task stays blocked until every target agrees and the original constraint is validated or the object is absent. If a later release goes straight to a target, pass the accepted cleanup artifact as the third argument. The tool checks its trusted digest, exact history prefix, database project and catalog at the corresponding boundary. It then verifies the live outcome under the target lock. A reintroduced object can reopen the task. Recheck consumer and rollback safety with the owning controller before submitting the ordinary cleanup migration. The package neither schedules jobs nor creates commits.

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
pts-migrate qualify --at "$commit" --app "$application" --out "$release"
```

Use the same trusted artifact and digest on both paths. Rehearse the actual conversion before cutover. Supply `PTS_MIGRATE_URL`, the independently provisioned target key and the [host inventory program](#reconciling-a-target).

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

If more steps are pending, the receipt lists `remaining`, returns `status: 'pending'` and the CLI exits with 2. Use `apply` with that same archive. Current application query verification runs at the final boundary. Require a complete status before switching traffic.

### Upgrading a beta.3 installation

Finish any previous enrollment and pending deployment with its original beta.3 archive and runner. Preserve the original native SQL files, ledger and receipt. Do not adopt again. Beta.4 removed the `legacy` and `enroll` commands, historical inventory adapters and `enrollment` qualification option. It still checks recorded beta.3 enrollment evidence.

For the first upgrade, include the full beta.3 archive that wrote the last applied migration, or a compact record derived from it, in `from`. Also include all supported consumers. The new runner can read a beta.3 release as evidence. To deploy, qualify a new release with the new runner. Use `apply` even for an application-only release to bind the project and schema scope once. `status` reports pending binding work and leaves the target untouched. Subsequent deployments can use a committed base independently of the old writer.

### Application schema boundaries

The default catalog covers all non-system schemas except the runner's own ledger. A builder can explicitly name independently managed schemas with `externalSchemas` or `--external-schemas jobs,platform`. Exclude those schemas when taking the baseline dump. The list is frozen in the artifact, retained releases must agree, and no application migration may leave any of those schemas in its clean replay. Changes inside those namespaces do not cause deployment drift. All other namespaces, including `public`, stay checked. This scopes catalog comparison. Use database grants to separate administrative authority and exercise cross-schema integrations independently. A database-wide cleanup inspection still reports observations from the whole database. Qualification inherits the scope from retained evidence if omitted. All supplied releases must agree. For a database-only base, supply the approved scope through the host. An existing binding refuses scope changes.

See [the installed package exercise](https://github.com/fli/postgres-typed-sql/blob/main/tools/workspace/installed-migrate.mjs) and [runtime evidence](https://github.com/fli/postgres-typed-sql/blob/main/docs/runtime-evidence.md) for working examples of the host and target APIs.
