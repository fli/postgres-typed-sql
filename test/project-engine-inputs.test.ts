import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { openQueryProject } from '../src/query-project.js'

const execFileAsync = promisify(execFile)

test('staged PGlite omits declarations, CommonJS builds and source maps', async () => {
  const root = join(import.meta.dirname, '../src/vendor/pglite')
  const files = await readdir(root, { recursive: true })
  assert(files.includes('index.js'))
  assert(files.includes('initdb.wasm'))
  for (const name of ['pglite.data', 'pglite.wasm']) {
    assert(files.includes(`${name}.gz`))
    assert(!files.includes(name))
  }
  for (const file of files) {
    assert.doesNotMatch(file, /\.(?:d\.ts|d\.cts|cjs|map)$/u)
    if (file.endsWith('.js')) {
      const source = await readFile(join(root, file), 'utf8')
      assert.doesNotMatch(source, /sourceMappingURL=|\.cjs['"`]/u, file)
    }
  }
})

test('project snapshots verify extension archives, engine JavaScript and both packed assets', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'typed-sql-engine-inputs-')))
  const tool = join(root, 'tool')
  await mkdir(tool)
  try {
    await cp(new URL('../src/', import.meta.url), join(tool, 'dist'), { recursive: true })
    await cp(new URL('../package.json', import.meta.url), join(tool, 'package.json'))
    await writeFile(join(root, 'schema.sql'), 'create table widget (name citext);')
    await writeFile(join(root, 'query.typed.sql'), 'select name from widget')
    await writeFile(
      join(root, 'config.mjs'),
      `import {appendFileSync, existsSync, readFileSync} from 'node:fs';
      const trigger = new URL('./change-asset', import.meta.url);
      process.on('message', () => {
        if (existsSync(trigger)) appendFileSync(readFileSync(trigger, 'utf8'), Buffer.of(0));
      });
      export default {schema:'schema.sql',include:['.'],extensions:['citext'],imports:{runtime:'postgres-typed-sql/runtime',scalars:'postgres-typed-sql/scalars'}}`
    )
    const script = `
      import assert from 'node:assert/strict';
      import {createHash} from 'node:crypto';
      import {appendFile, readFile, rm, stat, writeFile} from 'node:fs/promises';
      import {pathToFileURL} from 'node:url';
      const {openQueryProject} = await import(pathToFileURL(process.argv[1] + '/tool/dist/query-project.js').href);
      const project = await openQueryProject(process.argv[1] + '/config.mjs');
      try {
        const snapshot = await project.analyzeProject();
        const archive = snapshot.inputs.find(input => input.role === 'engine' && input.path.endsWith('/citext.tar.gz'));
        assert(archive, 'enabled extension archive is a verified engine input');
        assert(snapshot.inputs.some(input => input.role === 'engine' && input.path.endsWith('/pglite/index.js')));
        assert(snapshot.inputs.some(input => input.role === 'engine' && input.path.endsWith('/pgdata.tar.gz')));
        await project.verify(snapshot);
        const original = await readFile(archive.path);
        await appendFile(archive.path, 'changed');
        await assert.rejects(project.verify(snapshot), /input changed/);
        await writeFile(archive.path, original);
        await project.verify(snapshot);

        const trigger = process.argv[1] + '/change-asset';
        for (const name of ['pglite.data.gz', 'pglite.wasm.gz']) {
          const asset = snapshot.inputs.find(input => input.role === 'engine' && input.path.endsWith('/pglite/' + name));
          assert(asset, name);
          const packed = await readFile(asset.path);
          assert.equal(asset.sha256, createHash('sha256').update(packed).digest('hex'));
          const changed = error => error.message.includes('input changed') && error.message.endsWith(asset.path);
          await writeFile(trigger, asset.path);
          try {
            for (const offset of [0, Math.floor(packed.length / 2), packed.length - 1]) {
              const edited = Buffer.from(packed);
              edited[offset] ^= 1;
              await writeFile(asset.path, edited);
              await assert.rejects(project.verify(snapshot), changed);
              assert.equal((await stat(asset.path)).size, packed.length, 'worker must not run after an input edit');
            }
            await writeFile(asset.path, packed);
            await assert.rejects(project.sources(), changed);
            assert.equal((await stat(asset.path)).size, packed.length + 1, 'worker appended a byte during the request');
          } finally {
            await rm(trigger);
            await writeFile(asset.path, packed);
          }
          await project.verify(snapshot);
        }
      } finally {await project.close();}
    `
    const result = await execFileAsync(process.execPath, ['--input-type=module', '--eval', script, root])
    assert.equal(result.stderr, '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('large configuration inputs reject same-size edits and missing files in order until restored', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'typed-sql-large-inputs-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'config.mjs')
  const first = join(root, 'first.bin')
  const second = join(root, 'second.bin')
  const original = Buffer.alloc(256 * 1024)
  const changed = Buffer.from(original)
  changed[changed.length - 1] = 1
  const timestamp = new Date('2025-01-01T00:00:00Z')
  const write = async (path: string, bytes: Buffer) => {
    await writeFile(path, bytes)
    await utimes(path, timestamp, timestamp)
  }
  await writeFile(config, "export default {schema:'schema.sql',include:['.']}")
  await writeFile(join(root, 'schema.sql'), 'create table widget (id integer);')
  await write(first, original)
  await write(second, original)
  const project = await openQueryProject(config, { configDependencies: [second, first] })
  try {
    await project.sources()
    await write(first, changed)
    await rm(second)
    await assert.rejects(project.sources(), /SQL configuration input changed.*first\.bin$/u)
    await write(first, original)
    await assert.rejects(project.sources(), /SQL configuration input changed.*second\.bin$/u)
    await write(second, changed)
    await assert.rejects(project.sources(), /SQL configuration input changed.*second\.bin$/u)
    await write(second, original)
    await project.sources()
  } finally {
    await project.close()
  }
})

test('large configuration replacements must match every block and end at the same byte', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'typed-sql-replacements-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'config.mjs')
  const input = join(root, 'input.bin')
  const replacement = join(root, 'replacement.bin')
  const block = 1024 * 1024
  const original = Buffer.alloc(2 * block, 1).fill(2, block)
  await writeFile(config, "export default {schema:'schema.sql',include:['.']}")
  await writeFile(join(root, 'schema.sql'), 'create table widget (id integer);')
  await writeFile(input, original)
  const project = await openQueryProject(config, { configDependencies: [input] })
  try {
    await project.sources()
    const rejectReplacement = async (bytes: Buffer) => {
      await writeFile(replacement, bytes)
      await rename(replacement, input)
      await assert.rejects(project.sources(), /SQL configuration input changed.*input\.bin$/u)
    }
    for (const offset of [0, block - 1, block, original.length - 1]) {
      const changed = Buffer.from(original)
      changed[offset] = 3
      await rejectReplacement(changed)
    }
    await rejectReplacement(original.subarray(0, -1))
    await rejectReplacement(Buffer.concat([original, Buffer.of(3)]))
    await writeFile(input, original)
    await project.sources()
    await rm(input)
    await mkdir(input)
    const error = await readFile(input).catch((error: unknown) => error)
    assert.ok(error instanceof Error)
    await assert.rejects(project.sources(), error)
  } finally {
    await project.close()
  }
})

test('overlapping requests share only scans that have not started', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'typed-sql-scan-batch-')))
  const tool = join(root, 'tool')
  await mkdir(tool)
  try {
    await cp(new URL('../src/', import.meta.url), join(tool, 'dist'), { recursive: true })
    await cp(new URL('../package.json', import.meta.url), join(tool, 'package.json'))
    const modulePath = join(tool, 'dist/query-project.js')
    const source = await readFile(modulePath, 'utf8')
    const instrumented = source.replace("from 'node:fs/promises'", "from './read-file-hook.js'")
    assert.notEqual(instrumented, source)
    await writeFile(modulePath, instrumented)
    await writeFile(
      join(tool, 'dist/read-file-hook.js'),
      `import {readFile as realReadFile} from 'node:fs/promises';
      export {open} from 'node:fs/promises';
      export const state = {target: '', count: 0};
      export let enteredResolve, releaseResolve;
      export const entered = new Promise(resolve => { enteredResolve = resolve });
      export const release = new Promise(resolve => { releaseResolve = resolve });
      export async function readFile(path) {
        const count = path === state.target ? ++state.count : 0;
        const content = await realReadFile(path);
        if (count === 1) {
          enteredResolve();
          await release;
        }
        return content;
      }`
    )
    await writeFile(join(root, 'schema.sql'), 'create table widget (id integer);')
    await writeFile(
      join(root, 'config.mjs'),
      `import {appendFileSync} from 'node:fs';
      process.on('message', message => appendFileSync(new URL('./requests', import.meta.url), message.operation + '\\n'));
      export default {schema:'schema.sql',include:['.']}`
    )
    const script = `
      import assert from 'node:assert/strict';
      import {readFile, writeFile} from 'node:fs/promises';
      import {setImmediate} from 'node:timers/promises';
      import {pathToFileURL} from 'node:url';
      const base = process.argv[1];
      const {openQueryProject} = await import(pathToFileURL(base + '/tool/dist/query-project.js'));
      const hook = await import(pathToFileURL(base + '/tool/dist/read-file-hook.js'));
      const config = base + '/config.mjs';
      const original = await readFile(config, 'utf8');
      const project = await openQueryProject(config);
      try {
        hook.state.target = config;
        const first = project.sources();
        const second = project.sources();
        const firstResults = Promise.allSettled([first, second]);
        await hook.entered;
        await setImmediate();
        assert.equal(hook.state.count, 1);
        const late = project.sources();
        const lateResult = assert.rejects(late, /input changed/);
        await setImmediate();
        await writeFile(config, original + '\\n');
        hook.releaseResolve();
        await lateResult;
        for (const result of await firstResults) {
          assert.equal(result.status, 'rejected');
          assert.match(result.reason.message, /input changed/);
        }
        assert.equal(await readFile(base + '/requests', 'utf8'), 'inventory\\ninventory\\n');
        await writeFile(config, original);
        await project.sources();
      } finally {
        hook.releaseResolve();
        await project.close();
      }
    `
    const result = await execFileAsync(process.execPath, ['--input-type=module', '--eval', script, root], {
      timeout: 30000,
    })
    assert.equal(result.stderr, '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
