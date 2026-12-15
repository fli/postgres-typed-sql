import { PGlite } from './vendor/pglite/index.js'
import { btree_gin } from './vendor/pglite/contrib/btree_gin.js'
import { btree_gist } from './vendor/pglite/contrib/btree_gist.js'
import { citext } from './vendor/pglite/contrib/citext.js'
import { hstore } from './vendor/pglite/contrib/hstore.js'
import { pg_stat_statements } from './vendor/pglite/contrib/pg_stat_statements.js'
import { pg_trgm } from './vendor/pglite/contrib/pg_trgm.js'
import { pgcrypto } from './vendor/pglite/contrib/pgcrypto.js'
import { uuid_ossp } from './vendor/pglite/contrib/uuid_ossp.js'

const analyzerExtension = {
  name: 'postgres_typed_sql_analyzer',
  async setup(_pg: unknown, emscriptenOpts: unknown) {
    return {
      emscriptenOpts,
      bundlePath: new URL('./vendor/postgres_typed_sql_analyzer.tar.gz', import.meta.url),
    }
  },
}

export const extensionRegistry = {
  analyzer: analyzerExtension,
  btree_gin,
  btree_gist,
  citext,
  hstore,
  pg_stat_statements,
  pg_trgm,
  pgcrypto,
  uuid_ossp,
}

export { PGlite }
