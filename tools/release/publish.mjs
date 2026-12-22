import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

export const registry = 'https://registry.npmjs.org/'
const confirmationWindow = 6 * 60_000
const clock = { now: () => performance.now(), wait: delay }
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

export function archiveIntegrity(bytes) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64')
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
    integrity: archiveIntegrity(bytes),
  }
}

export async function observePackage(selection, base = registry, timeout = 15000) {
  const name = encodeURIComponent(selection.name)
  const version = encodeURIComponent(selection.version)
  const response = await globalThis.fetch(new URL(name + '/' + version, base), {
    signal: globalThis.AbortSignal.timeout(timeout),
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
export async function publishSelected(selection, submit, base = registry, timer = clock) {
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
    // npm can acknowledge an upload minutes before the version is readable.
    // Include registry latency in the budget and only retry reads.
    const deadline = timer.now() + confirmationWindow
    let backoff = 1000
    while (timer.now() < deadline) {
      const timeout = Math.max(1, Math.min(15000, Math.ceil(deadline - timer.now())))
      if ((await observePackage(selection, base, timeout)) === 'present') {
        step('present')
        return 'confirmed'
      }
      const remaining = deadline - timer.now()
      if (remaining <= 0) break
      const wait = Math.min(backoff, remaining)
      await timer.wait(wait)
      if (wait >= remaining) break
      step('retryRead')
      backoff = Math.min(backoff * 2, 15_000)
    }
    throw new Error(
      `Could not confirm ${selection.name}@${selection.version} within six minutes. Reconcile the same receipt before retrying.`,
      { cause: failure }
    )
  } catch (error) {
    step('reject')
    throw error
  }
}

export function compilerPeer() {
  const { version } = JSON.parse(
    readFileSync(new URL('../../packages/postgres-typed-sql/package.json', import.meta.url), 'utf8')
  )
  return { name: 'postgres-typed-sql', version }
}

// A fresh compiler build can have different PostgreSQL template bytes even
// at the same version. A migration-only release must use the published peer
// exercised by the read-only job. Never submit the compiler in this mode.
export async function selectRelease(products, directory, commit, proof = {}, base = registry) {
  if (!['compiler', 'both', 'migrate'].includes(products)) throw new Error('Unknown release selection')
  const migration = () => selectedPackage(join(directory, 'migrate'), commit, 'migrate')
  if (products === 'migrate') {
    const selected = migration()
    if (!proof.compiler || proof.migration !== selected.integrity)
      throw new Error('Missing or mismatched published peer check')
    if ((await observePackage({ ...compilerPeer(), integrity: proof.compiler }, base)) !== 'present')
      throw new Error('The tested compiler is missing from npm')
    return [selected]
  }
  const compiler = selectedPackage(join(directory, 'postgres-typed-sql'), commit)
  return products === 'both' ? [compiler, migration()] : [compiler]
}

// A trusted npm publisher can publish with one tag even when it has no
// permission to move a second tag. Set the primary in the publish itself.
// Never use a retry of a previous release to promote it over a newer one.
export async function publishChannel(selection, channel, run, base = registry, timer = clock) {
  if (!['beta', 'latest'].includes(channel)) throw new Error('Unknown npm channel')
  const { name, version } = selection
  const result = await publishSelected(
    selection,
    (tarball) => run(['publish', tarball, '--access', 'public', '--provenance', '--tag', channel, '--registry', base]),
    base,
    timer
  )

  const read = async () => {
    const response = await globalThis.fetch(new URL(encodeURIComponent(name), base), {
      signal: globalThis.AbortSignal.timeout(15000),
      cache: 'no-store',
    })
    if (!response.ok) throw new Error('Cannot read npm tags, HTTP ' + response.status)
    const { 'dist-tags': tags, time, versions } = await response.json()
    if (tags?.[channel] !== version || versions?.[version]?.dist?.integrity !== selection.integrity) return
    return { beta: tags.beta, time }
  }
  // The version endpoint and package metadata can become visible at different times.
  const observe = async (ready) => {
    for (let i = 0; i < 12; i++) {
      if (i) await timer.wait(5000)
      const state = await read()
      if (state && ready(state)) return state
    }
  }
  const current = await observe(() => true)
  if (!current)
    throw new Error(
      `Cannot verify ${channel} for ${name}@${version} after archive confirmation. No tag change attempted.`
    )
  if (channel !== 'latest' || !/-beta\.\d+$/u.test(version)) return { result }
  if (current.beta === version) return { result, beta: true }
  if (current.beta && !(Date.parse(current.time?.[current.beta]) < Date.parse(current.time?.[version])))
    throw new Error('Refusing to replace a newer or unknown beta for ' + name)
  try {
    await run(['dist-tag', 'add', name + '@' + version, 'beta', '--registry', base])
  } catch {
    // A lost acknowledgement can still mean a successful update. Read back
    // public metadata and never fall back to a personal token or browser.
  }
  const confirmed = await observe((tags) => tags.beta === version)
  return { result, beta: !!confirmed }
}

// Both archives may already have shipped when only a secondary tag is
// missing. Finish checking each selected package and fail the release as a
// whole. A rerun reconciles the same receipts without another publish.
export async function publishRelease(packages, channel, run, report, base = registry, timer = clock) {
  const missing = []
  for (const selected of packages) {
    const { result, beta } = await publishChannel(selected, channel, run, base, timer)
    const id = selected.name + '@' + selected.version
    report(`${id} ${result}, verified under ${channel}${beta ? ' and beta' : ''}`)
    if (beta === false) missing.push(id)
  }
  if (missing.length)
    throw new Error(
      `Partial publication: beta not confirmed for ${missing.join(', ')}. Check trusted publisher dist-tag permission and rerun with the same archives.`
    )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , products, commit, channel = 'beta'] = process.argv
  // Verify every selected archive before the first possible write.
  const packages = await selectRelease(products, 'artifacts/npm-pack', commit, {
    compiler: process.env.TESTED_COMPILER,
    migration: process.env.TESTED_MIGRATION,
  })
  await publishRelease(
    packages,
    channel,
    (args) => execFileSync('npm', args, { stdio: 'inherit' }),
    (line) => process.stdout.write(line + '\n')
  )
}
