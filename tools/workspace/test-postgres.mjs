import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { withCluster } from '../../packages/migrate/dist/database.js'

// Keep the public package's independent test entry point. The full workspace
// already has the native tools, so it can run the database cases by default.
async function verify(url) {
  const child = spawn('pnpm', ['run', 'test:postgres'], {
    stdio: 'inherit',
    env: { ...process.env, POSTGRES_TYPED_SQL_TEST_URL: url },
  })
  const [code] = await once(child, 'exit')
  process.exitCode = code ?? 1
}

if (process.env.POSTGRES_TYPED_SQL_TEST_URL) await verify(process.env.POSTGRES_TYPED_SQL_TEST_URL)
else
  await withCluster(async (cluster) => {
    const db = await cluster.database()
    process.stdout.write('Running workspace checks on an isolated PostgreSQL database.\n')
    await verify(db.url)
  })
