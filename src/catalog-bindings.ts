import { digest } from './artifact-io.js'

// Keep complete overload sets. A previously unselected overload can become
// the best match even when the old pg_proc row is byte-for-byte unchanged.
interface Procedure {
  proname: string
  pronamespace: string
  prokind: string
  proargtypes: string[]
  prorettype: string
  provariadic: string
  pronargdefaults: number
  proretset: boolean
}
interface NamedType {
  oid: string
  name: string
  visible: boolean
  definition: unknown
}

export interface Bindings {
  functions: [string, string, boolean][]
  types: [string, string][]
}

// A cast can affect resolution through either its input or output type.
// Keep the implementing function with each cast, including its body.
export function castBindings(casts: [{ castsource: string; casttarget: string }, unknown][]) {
  const hashes = new Map<string, string[]>()
  for (const entry of casts) {
    const hash = digest(JSON.stringify(entry))
    for (const oid of [entry[0].castsource, entry[0].casttarget]) {
      const list = hashes.get(oid) ?? []
      list.push(hash)
      hashes.set(oid, list)
    }
  }
  return new Map([...hashes].map(([oid, list]) => [oid, digest(JSON.stringify(list))]))
}

export function catalogBindings(
  namespace: number,
  types: NamedType[],
  procedures: Procedure[],
  casts: ReadonlyMap<string, string>
): Bindings {
  const blocked = new Set(types.map((t) => t.name))
  const byName = new Map<string, Procedure[]>()
  for (const proc of procedures) {
    if (Number(proc.pronamespace) !== namespace || blocked.has(proc.proname)) continue
    const list = byName.get(proc.proname) ?? []
    list.push(proc)
    byName.set(proc.proname, list)
  }
  const functions: Bindings['functions'] = []
  for (const [name, overloads] of byName) {
    if (
      !overloads.every(
        (p) =>
          p.prokind === 'f' &&
          !p.proretset &&
          Number(p.provariadic) === 0 &&
          p.pronargdefaults === 0 &&
          Array.isArray(p.proargtypes) &&
          p.proargtypes.length <= 1 &&
          p.proargtypes.every((oid) => oid === '23' || oid === '20') &&
          [16, 20, 21, 23, 25, 1082, 2950, 3802].includes(Number(p.prorettype))
      )
    )
      continue
    const conversions = overloads.map((p) => [casts.get(p.prorettype), ...p.proargtypes.map((oid) => casts.get(oid))])
    functions.push([
      name,
      digest(JSON.stringify([overloads, conversions, casts.get('23')])),
      overloads.some((p) => Number(p.prorettype) === 3802),
    ])
  }
  return {
    functions,
    types: types
      .filter((t) => t.visible && t.definition)
      .map((t) => [
        t.name,
        digest(JSON.stringify([t.definition, casts.get(t.oid), casts.get('23'), casts.get('705')])),
      ]),
  }
}

export function expressionBindings(bindings: Bindings, environment: string) {
  const functions = new Map(bindings.functions.map(([name, hash, json]) => [name, { hash, json }]))
  const types = new Map(bindings.types)
  return (text: string) => {
    const select = /^select\s+([^\s;][^;]*)$/iu.exec(text.trim().replace(/;$/u, ''))?.[1]
    if (!select) return
    const fields = select.split(',')
    if (fields.length > 64) return
    const keys: string[] = []
    let json = false
    for (const field of fields) {
      const item = field.trim().toLowerCase()
      const call = /^public\.([a-z_]\w{0,62})\(\s*(?:[0-9]{1,9}\s*)?\)\s+as\s+[a-z_]\w{0,62}$/u.exec(item)
      if (call?.[1]) {
        const binding = functions.get(call[1])
        if (!binding) return
        keys.push(binding.hash)
        json ||= binding.json
        continue
      }
      // Only direct int4 constants, enum labels, and domains over built-in
      // scalars without user checks. Reject expressions and escaped literals.
      const literal = /^(?:[0-9]{1,9}|'[a-z0-9_ ]*')(?:::(?:public\.)?([a-z_]\w{0,62}))?\s+as\s+[a-z_]\w{0,62}$/u.exec(
        item
      )
      if (!literal) return
      if (literal[1]) {
        const hash = types.get(literal[1])
        if (!hash) return
        keys.push(hash)
      }
    }
    return { hash: digest(JSON.stringify([environment, keys])), json }
  }
}
