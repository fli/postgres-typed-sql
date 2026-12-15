import { withClient, type Scratch } from './database.js'
import { flow } from './flow.js'
import { splitExercise, type Source } from './history.js'
import { MigrationError, reason } from './io.js'
import { assertions } from './runner.js'

// Only a disposable database can supply a clone. The production runner
// never receives write exercises or a connection to their databases.
export async function exercise(database: Scratch, programs: readonly Source[], boundary?: string) {
  for (const program of programs) {
    const { writer, expect } = await splitExercise(program)
    const life = flow('WriterExercise', 'selected', {
      selected: { clone: 'isolating' },
      isolating: { write: 'writing', reject: 'held' },
      writing: { committed: 'checking', reject: 'held' },
      checking: { verified: 'discarding', reject: 'held' },
      discarding: { discarded: 'passed', reject: 'held' },
      passed: {},
      held: {},
    })
    life.go('clone')
    try {
      const copy = await database.clone()
      try {
        await withClient(copy.url, async (client) => {
          life.go('write')
          // One simple-query request commits the write, including deferred
          // triggers. Check its visible effect in a new read-only transaction.
          await client.query(writer.sql)
          life.go('committed')
          await assertions(client, [expect])
          life.go('verified')
        })
      } finally {
        await copy.dispose()
      }
      life.go('discarded')
    } catch (error) {
      life.go('reject')
      throw new MigrationError(
        'EXERCISE_FAILED',
        program.file + (boundary ? ' after ' + boundary : '') + ' — ' + reason(error),
        error
      )
    }
  }
}
