import { relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'tsrs/ast'
import {
  API,
  DiagnosticCategory,
  SignatureKind,
  SymbolFlags,
  formatDiagnostics,
  isTupleType,
  type Checker,
  type Project,
  type Symbol as TsSymbol,
  type Type,
} from 'tsrs/sync'

interface Options {
  root: string
  project: string
  include: readonly string[]
  handlers: readonly string[]
  runExternalCode: boolean
}

interface Site {
  expression: ts.Expression
  bindings?: ts.ArrayBindingPattern
  discarded?: boolean
  policy?: boolean
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAwaitExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isTypeAssertion(expression) ||
    ts.isNonNullExpression(expression) ||
    ts.isSatisfiesExpression(expression)
  )
    expression = expression.expression
  return expression
}

// Limit the default semantic queries to expressions whose value is dropped.
function candidates(file: ts.SourceFile, strict: boolean) {
  const sites = new Map<ts.Expression, Site>()
  function discard(node: ts.Expression, bindings?: ts.ArrayBindingPattern) {
    const expression = unwrap(node)
    if (ts.isConditionalExpression(expression)) {
      discard(expression.whenTrue, bindings)
      discard(expression.whenFalse, bindings)
      return
    }
    if (ts.isBinaryExpression(expression)) {
      switch (expression.operatorToken.kind) {
        case ts.SyntaxKind.AmpersandAmpersandToken:
        case ts.SyntaxKind.BarBarToken:
        case ts.SyntaxKind.QuestionQuestionToken:
        case ts.SyntaxKind.CommaToken:
          discard(expression.right, bindings)
          return
      }
    }
    if (ts.isArrayLiteralExpression(expression)) {
      for (const [i, element] of expression.elements.entries()) {
        if (missingSlot(bindings, i)) discard(element)
      }
      return
    }
    sites.set(expression, { expression, bindings, discarded: true })
  }
  function visit(node: ts.Node) {
    if (ts.isExpressionStatement(node) || ts.isVoidExpression(node)) discard(node.expression)
    if (ts.isForStatement(node)) {
      if (node.initializer && !ts.isVariableDeclarationList(node.initializer)) discard(node.initializer)
      if (node.incrementor) discard(node.incrementor)
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) discard(node.left)
    if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer)
      discard(node.initializer, node.name)
    if (strict && ts.isCallExpression(node)) sites.set(node, { ...sites.get(node), expression: node, policy: true })
    node.forEachChild(visit)
  }
  visit(file)
  return [...sites.values()]
}

// Resolve the actual computed property declaration. Object shapes, method names
// and unrelated declarations named ReadResult/WriteResult are not evidence.
function resultMarkers({ program, checker }: Project) {
  const own = fileURLToPath(new URL('./database-execution.d.ts', import.meta.url))
  const files = program
    .getSourceFileNames()
    .filter((name) => resolve(name) === own || name.endsWith('/postgres-typed-sql/dist/database-execution.d.ts'))
  const markers = new Map<string, TsSymbol>()
  for (const path of files) {
    const file = program.getSourceFile(path)
    function visit(node: ts.Node) {
      if (
        ts.isPropertySignatureDeclaration(node) &&
        ts.isComputedPropertyName(node.name) &&
        ts.isIdentifier(node.name.expression) &&
        node.name.expression.text === 'checkedResult'
      ) {
        const symbol = checker.getSymbolAtLocation(node.name)
        if (symbol) markers.set(symbol.name, symbol)
      }
      node.forEachChild(visit)
    }
    file?.forEachChild(visit)
  }
  if (!markers.size)
    throw new Error('The TypeScript project must import a postgres-typed-sql runtime with checked results.')
  return markers
}

function target(checker: Checker, symbol: TsSymbol) {
  return symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
}

function handlersFor({ program, checker }: Project, options: Options) {
  const handlers = new Set<TsSymbol>()
  for (const item of options.handlers) {
    const parts = item.split('#')
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('Expected --handler <file#export>.')
    const source = program.getSourceFile(resolve(options.root, parts[0]))
    const module = source && checker.getSymbolAtLocation(source)
    const member = module && checker.getMemberInModuleExports(module, parts[1])
    if (!member || !checker.getSignaturesOfType(checker.getTypeOfSymbol(member), SignatureKind.Call).length)
      throw new Error(`Expected a callable export in this TypeScript project for --handler ${item}.`)
    handlers.add(target(checker, member))
  }
  return handlers
}

function accepted(
  expression: ts.Expression,
  checker: Checker,
  handlers: ReadonlySet<TsSymbol>,
  checked: (type: Type) => boolean
) {
  function approved(node: ts.Node | undefined) {
    if (!node || !ts.isIdentifier(node)) return false
    const symbol = checker.getSymbolAtLocation(node)
    return symbol && handlers.has(target(checker, symbol))
  }

  let current: ts.Expression = expression
  while (ts.isAwaitExpression(current.parent) || ts.isParenthesizedExpression(current.parent)) current = current.parent
  const parent = current.parent
  if (ts.isCallExpression(parent) && parent.arguments[0] === current && approved(parent.expression))
    return checked(checker.getTypeAtLocation(current))
  if (
    ts.isPropertyAccessExpression(parent) &&
    parent.name.text === 'then' &&
    ts.isCallExpression(parent.parent) &&
    parent.parent.expression === parent &&
    approved(parent.parent.arguments[0])
  )
    return true

  // Verify that forwarding preserves the checked return type, including contextual void callbacks.
  let fn: ts.Node = parent
  if (ts.isReturnStatement(parent)) {
    while (!ts.isFunctionLike(fn) && !ts.isSourceFile(fn)) fn = fn.parent
  } else if (!ts.isArrowFunction(parent) || parent.body !== current) return false
  if (!ts.isFunctionLike(fn) || ts.isCallExpression(fn.parent)) return false
  const returnsResult = (signature: ReturnType<Checker['getSignatureFromDeclaration']>) => {
    const type = checker.getReturnTypeOfSignature(signature)
    return checked(checker.getAwaitedType(type) ?? type)
  }
  if (!returnsResult(checker.getSignatureFromDeclaration(fn))) return false
  if (ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) {
    const context = checker.getContextualType(fn)
    if (context && !checker.getSignaturesOfType(context, SignatureKind.Call).every(returnsResult)) return false
  }
  return true
}

function missingSlot(bindings: ts.ArrayBindingPattern | undefined, index: number) {
  if (!bindings) return true
  const slot = bindings.elements[index]
  // tsrs represents a hole in a binding pattern as a nameless BindingElement.
  return slot ? !slot.name : !bindings.elements.some((item) => item.dotDotDotToken)
}

function checkProject(api: API, project: Project, options: Options) {
  const { program, checker } = project
  const sources = program
    .getSourceFileNames()
    .filter((name) => /\.[cm]?[jt]sx?$/u.test(name) && !/\.d\.[cm]?ts$/u.test(name) && !name.includes('/node_modules/'))
  const paths = options.include.map((item) => resolve(options.root, item))
  const contains = (dir: string, file: string) => file === dir || file.startsWith(dir + sep)
  for (const path of paths) {
    if (!sources.some((name) => contains(path, resolve(name))))
      throw new Error(`No project sources match --include ${path}.`)
  }
  const files = paths.length ? sources.filter((name) => paths.some((path) => contains(path, resolve(name)))) : sources
  const diagnostics = [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getSyntacticDiagnostics(files),
    ...program.getSemanticDiagnostics(files),
  ].filter((d) => d.category === DiagnosticCategory.Error)
  if (diagnostics.length) throw new Error(formatDiagnostics(diagnostics, api))
  if (!files.length) throw new Error('No source files. Select a TypeScript project containing application code.')

  const markers = resultMarkers(project)
  const handlers = handlersFor(project, options)
  const cache = new Map<Type, boolean>()
  function marked(properties: readonly TsSymbol[]) {
    return properties.some((property) => {
      const marker = markers.get(property.name)
      if (!marker) return false
      if (marker === property) return true
      // Mapped types such as Readonly create new symbols for the same declaration.
      const original = marker.declarations[0]
      return (
        original &&
        property.declarations.some((d) => d.sourceFileId === original.sourceFileId && d.index === original.index)
      )
    })
  }
  function checked(type: Type) {
    return cache.get(type) ?? marked(checker.getPropertiesOfType(checker.getNonNullableType(type)))
  }
  const errors: string[] = []
  for (const path of files) {
    const file = program.getSourceFile(path)
    if (!file) throw new Error(`Unable to read project source ${path}.`)
    const sites = candidates(file, handlers.size > 0)
    // Keep IPC bounded, including for generated code and large application modules.
    for (let start = 0; start < sites.length; start += 256) {
      const batch = sites.slice(start, start + 256)
      const types = checker.getTypeAtLocation(batch.map((site) => site.expression))
      const awaited = api.batch(...types.map((type) => checker.getAwaitedType.gen(type)))
      const results = types.map((type, i) => awaited[i] ?? type)
      const tuples = results.filter(isTupleType)
      const slots = api.batch(...tuples.map((tuple) => checker.getTypeArguments.gen(tuple)))
      const pending = [...new Set([...results, ...slots.flat()])].filter((type) => !cache.has(type))
      const present = api.batch(...pending.map((type) => checker.getNonNullableType.gen(type)))
      const properties = api.batch(...present.map((type) => checker.getPropertiesOfType.gen(type)))
      pending.forEach((type, i) => cache.set(type, marked(properties[i] ?? [])))
      for (const [i, type] of results.entries()) {
        const site = batch[i]
        if (!site) continue
        const { expression, bindings, policy } = site
        if (isTupleType(type)) {
          if (!site.discarded) continue
          const parts = slots[tuples.indexOf(type)]
          if (!parts?.some((part, index) => missingSlot(bindings, index) && checked(part))) continue
        } else if (!checked(type) || (policy && accepted(expression, checker, handlers, checked))) continue
        const pos = file.getLineAndCharacterOfPosition(expression.getStart(file))
        const message = policy
          ? 'Return the checked SQL result or pass it directly to an approved handler.'
          : 'Discarded SQL result. Handle the outcome or return it to the caller.'
        errors.push(`${relative(options.root, path)}:${pos.line + 1}:${pos.character + 1} ${message}`)
      }
    }
  }
  return { files: files.length, errors }
}

export function checkResults(options: Options) {
  const config = resolve(options.root, options.project)
  const api = new API({ cwd: options.root, runExternalCode: options.runExternalCode })
  try {
    const snapshot = api.createSnapshot({ openProjects: [config] })
    try {
      const project = snapshot.getConfiguredProject(config)
      if (!project) throw new Error(`Could not load TypeScript project ${config}.`)
      return checkProject(api, project, options)
    } finally {
      snapshot.dispose()
    }
  } finally {
    api.close()
  }
}
