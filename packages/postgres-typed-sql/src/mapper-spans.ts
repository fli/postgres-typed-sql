import { compileNamedParameters } from './sql-source.js'
import { camelCasePropertyName } from './typescript-names.js'

type Span = [number, number, number, number, number, number]
interface Name {
  text: string
  start: number
}

function names(source: string) {
  const parameters: Name[] = []
  const words: Name[] = []
  compileNamedParameters(source, 'typed SQL', (kind, text, start) => {
    const name = { text, start }
    if (kind === 'parameter') parameters.push(name)
    else words.push(name)
  })
  return { parameters, words }
}

// Offsets in both texts are UTF-16 code units. Only map a result property
// with a single unambiguous SQL spelling. Never send edits to synthesized text.
export function sqlMappings(source: string, text: string): Span[] {
  const { parameters, words } = names(source)
  const spans: Span[] = []
  const unique = new Map<string, Name | null>()
  const record = (key: string, name: Name) => unique.set(key, unique.has(key) ? null : name)
  for (const word of words) {
    record(word.text, word)
    const property = camelCasePropertyName(word.text)
    if (property !== word.text) record(property, word)
  }
  const types = [
    ...text.matchAll(/^export (?:interface|type) \w+(Params|Row)\b[^\n]*(?:\n(?: {2}readonly [^\n]*\n)*\})?/gmu),
  ]
  for (const match of types.slice(-2)) {
    let ordinal = 0
    for (const field of match[0].matchAll(/^ {2}readonly ([a-zA-Z_$][\w$]*):/gmu)) {
      const property = field[1]
      if (!property) continue
      const name = match[1] === 'Params' ? parameters[ordinal++] : unique.get(property)
      if (!name || (name.text !== property && camelCasePropertyName(name.text) !== property)) continue
      spans.push([
        match.index + field.index + '  readonly '.length,
        property.length,
        name.start,
        name.text.length,
        name.text === property ? 0 : 2,
        1 | 8 | 16 | 64,
      ])
    }
  }
  return spans
}

export function diagnosticRange(source: string, message: string) {
  const line = /:(\d+): (?:malformed|unsupported|duplicate|invalid|unknown)/iu.exec(message)
  if (line) {
    const start = source
      .split(/(?<=\n)/u)
      .slice(0, Number(line[1]) - 1)
      .join('').length
    return { start, length: source.slice(start).split(/[\r\n]/u)[0]?.length ?? 0 }
  }
  const quoted = /(?:column|relation|type|function) "([^"]+)"/iu.exec(message)?.[1]
  if (quoted) {
    try {
      const matches = names(source).words.filter((name) => name.text === quoted)
      if (matches.length === 1 && matches[0]) return { start: matches[0].start, length: quoted.length }
    } catch {
      /* A lexical error may leave no usable range. */
    }
  }
  const token = /\$\d+/u.exec(message)
  if (token && message.includes('positional parameter') && source.includes(token[0]))
    return { start: source.indexOf(token[0]), length: token[0].length }
  return { start: 0, length: 0 }
}
