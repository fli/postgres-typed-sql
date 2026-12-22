import { digest } from './artifact-io.js'

// Fail closed for new implementation files. These leaf entry points never
// contribute to SQL inference, generation or the PostgreSQL image.
const clients = new Set([
  'cli.js',
  'check-results.js',
  'build-project.js',
  'esbuild.js',
  'vite.js',
  'content-mapper.js',
  'mapper-spans.js',
  'compiler-client.js',
  'compiler-transport.js',
  'compiler-server.js',
  'reader.js',
  'project.js',
  'compile-project.js',
])
const bootstrap = new Set([
  'engine.js',
  'analysis-schema.js',
  'embedded.js',
  'load-embedded.js',
  'native-engine.js',
  'supported-extensions.js',
  'schema-blocks.js',
  'schema-image.js',
  'schema-update.js',
])
const renderers = new Set(['runtime-render.js', 'declaration-render.js', 'catalog-generator.js'])

export function compatibility(
  files: readonly (readonly [string, string])[],
  assets: unknown,
  extensions: unknown,
  native: unknown,
  version: number
) {
  const key = (value: unknown) => digest(JSON.stringify(value))
  const code = new Map(files)
  const engine = key([
    3,
    process.versions.node.split('.')[0],
    process.versions.v8,
    files.filter(([file]) => bootstrap.has(file)),
    assets,
    extensions,
    native,
  ])
  const analysis = key([
    engine,
    version,
    process.versions.icu,
    files.filter(([file]) => !bootstrap.has(file) && !clients.has(file) && !renderers.has(file)),
  ])
  const runtime = key([analysis, code.get('runtime-render.js')])
  const declarations = key([analysis, code.get('declaration-render.js')])
  const catalog = key([analysis, code.get('catalog-generator.js')])
  return { engine, analysis, runtime, declarations, catalog }
}
