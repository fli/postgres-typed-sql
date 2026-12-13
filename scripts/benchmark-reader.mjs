// Time the two real backends on the same verified pack without invoking a type checker.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import { openPreparedProject } from '../dist/project.js'

const [config, file, addon] = process.argv.slice(2)
assert(config && file && addon, 'Pass config, trusted receipt JSON and absolute or relative reader.node path.')
const receipt = JSON.parse(readFileSync(file, 'utf8'))
const projects = {}
const admission = { node: [], rust: [] }
const lookup = { node: [], rust: [] }
const order = (i) => (i % 2 ? ['rust', 'node'] : ['node', 'rust'])
const elapsed = (start) => Number((performance.now() - start).toFixed(3))
for (let i = 0; i <= 4; i++)
  for (const name of order(i)) {
    if (name === 'rust') process.env.POSTGRES_TYPED_SQL_READER = resolve(addon)
    else delete process.env.POSTGRES_TYPED_SQL_READER
    const start = performance.now()
    projects[name] = await openPreparedProject(config, receipt)
    if (i) admission[name].push(elapsed(start))
  }
assert.deepEqual(projects.node.sources, projects.rust.sources)
const inputs = projects.node.sources.map((path) => [path, readFileSync(path, 'utf8')])
for (const [path, content] of inputs) {
  assert.equal(projects.node.compile(path, content), projects.rust.compile(path, content))
  assert.throws(() => projects.rust.declarations(path, content + ' '), /does not match/u)
}
const expected = inputs.map(([path, content]) => projects.node.declarations(path, content))
for (let i = 0; i <= 20; i++)
  for (const name of order(i)) {
    const reader = projects[name]
    const start = performance.now()
    const declarations = inputs.map(([path, content]) => reader.declarations(path, content))
    if (i) lookup[name].push(elapsed(start))
    assert.deepEqual(declarations, expected)
  }
process.stdout.write(JSON.stringify({ count: inputs.length, admission, lookup }) + '\n')
