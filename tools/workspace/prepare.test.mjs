import assert from 'node:assert/strict'
import test from 'node:test'
import { checkToolchain } from './prepare.mjs'

test('workspace requires exact runtime and package manager versions', () => {
  const check = (node, pnpm, manager = 'pnpm@10.3.2') => checkToolchain('24.0.3', manager, node, pnpm)
  check('24.0.3', '10.3.2')
  check('24.0.3', '10.3.2', 'pnpm@10.3.2+sha512.fixture')
  assert.throws(() => check('24.0.2', '10.3.2'), /Workspace tools/)
  assert.throws(() => check('24.0.3', '10.3.1'), /Workspace tools/)
  assert.throws(() => check('24.0.3', '10.3.2', 'npm@10.3.2'), /Workspace tools/)
})
