// Explicit local builds only. Never mutate the installed package.
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const [component, output] = process.argv.slice(2)
if (!['reader', 'postgres'].includes(component) || !output)
  throw new Error('Usage: node native/build.mjs <reader|postgres> <output-directory>')
const directory = resolve(output)
await mkdir(directory, { recursive: true })
if (component === 'reader') {
  const manifest = join(import.meta.dirname, 'reader', 'Cargo.toml')
  const target = join(directory, 'target')
  execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', manifest, '--target-dir', target], {
    stdio: 'inherit',
  })
  const lib =
    process.platform === 'darwin'
      ? 'libpts_reader.dylib'
      : process.platform === 'win32'
        ? 'pts_reader.dll'
        : 'libpts_reader.so'
  const out = join(directory, 'pts_reader.node')
  await copyFile(join(target, 'release', lib), out)
  process.stdout.write(out + '\n')
} else {
  const pgConfig = process.env.PG_CONFIG ?? 'pg_config'
  const version = execFileSync(pgConfig, ['--version'], { encoding: 'utf8' })
  if (!/\b18\.3\b/u.test(version)) throw new Error('Use PostgreSQL 18.3 development tools.')
  const temp = await mkdtemp(join(directory, 'pgxs-'))
  try {
    const source = join(import.meta.dirname, '../dist/native/postgres')
    for (const name of await readdir(source)) await copyFile(join(source, name), join(temp, name))
    execFileSync('make', ['PG_CONFIG=' + pgConfig], { cwd: temp, stdio: 'inherit' })
    const library = (await readdir(temp)).find((name) => /^postgres_typed_sql_analyzer\.(?:so|dylib)$/u.test(name))
    if (!library) throw new Error('PGXS did not produce the analyzer library.')
    await copyFile(join(temp, library), join(directory, library))
    process.stdout.write(join(directory, library) + '\n')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
