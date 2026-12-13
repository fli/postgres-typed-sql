export class PGlite {
  constructor(options: {
    readonly extensions?: Readonly<Record<string, unknown>>
    readonly fsBundle: { arrayBuffer(): Promise<ArrayBuffer> }
    readonly loadDataDir?: Pick<Blob, 'type' | 'arrayBuffer'>
    readonly pgliteWasmModule: object
  })
  readonly waitReady: Promise<void>
  exec(sql: string): Promise<unknown>
  query<Row = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[]
  ): Promise<{
    readonly fields: readonly { readonly dataTypeID: number; readonly name: string }[]
    readonly rows: Row[]
  }>
  dumpDataDir(compression: 'none'): Promise<Blob>
  close(): Promise<void>
}
