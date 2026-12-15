import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const registry = 'https://registry.npmjs.org/'
const receiptTool = fileURLToPath(new URL('./package-receipt.mjs', import.meta.url))
const events = channel('postgres-typed-sql.lifecycle')

function lifecycle() {
  const transitions = {
    selected: { verify: 'observing' },
    observing: { present: 'confirmed', missing: 'publishing', reject: 'held' },
    publishing: { acknowledged: 'reconciling', unknown: 'reconciling' },
    reconciling: { retryRead: 'reconciling', present: 'confirmed', reject: 'held' },
    confirmed: {},
    held: {},
  }
  let state = 'selected'
  return (event) => {
    const from = state
    const to = transitions[from][event]
    if (!to) throw new Error('Invalid publication transition ' + event)
    state = to
    if (events.hasSubscribers)
      events.publish({
        version: 1,
        owner: 'PackageRelease',
        event,
        from,
        to,
        id: ['PackageRelease', from, event, to].join('.'),
      })
  }
}

export function selectedPackage(directory, commit, product = 'compiler') {
  const tarball = execFileSync(process.execPath, [receiptTool, 'verify', directory, commit, product], {
    encoding: 'utf8',
  })
  const receipt = JSON.parse(readFileSync(join(directory, 'receipt.json'), 'utf8'))
  const bytes = readFileSync(tarball)
  if (createHash('sha256').update(bytes).digest('hex') !== receipt.sha256) throw new Error('Selected archive changed')
  return {
    name: receipt.name,
    version: receipt.version,
    tarball,
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  }
}

export async function observePackage(selection, base = registry) {
  const name = encodeURIComponent(selection.name)
  const version = encodeURIComponent(selection.version)
  const response = await globalThis.fetch(new URL(name + '/' + version, base), {
    signal: globalThis.AbortSignal.timeout(15000),
    cache: 'no-store',
  })
  if (response.status === 404) {
    await response.body?.cancel()
    return 'absent'
  }
  if (!response.ok) throw new Error('Cannot confirm package with registry, HTTP ' + response.status)
  const entry = await response.json()
  if (
    entry.name !== selection.name ||
    entry.version !== selection.version ||
    entry.dist?.integrity !== selection.integrity
  )
    throw new Error('The registry already contains different bytes for ' + name + '@' + version)
  return 'present'
}

// Only an observed 404 can authorize an attempt. Losing the response permits
// another read of this version, never a second publish in the same run.
export async function publishSelected(selection, submit, base = registry) {
  const step = lifecycle()
  step('verify')
  try {
    if ((await observePackage(selection, base)) === 'present') {
      step('present')
      return 'already present'
    }
    step('missing')
    let failure
    try {
      await submit(selection.tarball)
      step('acknowledged')
    } catch (error) {
      failure = error
      step('unknown')
    }
    for (const ms of [0, 1000, 3000, 6000]) {
      if (ms) {
        step('retryRead')
        await delay(ms)
      }
      if ((await observePackage(selection, base)) === 'present') {
        step('present')
        return 'confirmed'
      }
    }
    throw new Error('Publication could not be confirmed. Reconcile the same receipt before retrying.', {
      cause: failure,
    })
  } catch (error) {
    step('reject')
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , directory, commit, migrationDirectory] = process.argv
  // Verify the complete selection before submitting either archive. Confirm
  // the compiler on npm before publishing anything that depends on it.
  const packages = [selectedPackage(directory, commit)]
  if (migrationDirectory) packages.push(selectedPackage(migrationDirectory, commit, 'migrate'))
  for (const selected of packages) {
    const result = await publishSelected(selected, (tarball) => {
      execFileSync(
        'npm',
        ['publish', tarball, '--access', 'public', '--provenance', '--tag', 'beta', '--registry', registry],
        { stdio: 'inherit' }
      )
    })
    process.stdout.write(`${selected.name}@${selected.version} ${result}\n`)
  }
}
