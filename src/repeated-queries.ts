// DEBUG aid: warn when one request runs the same SELECT many times, the usual sign of a related object read in a
// loop (`for (const post of posts) await post.author`). Off unless settings.DEBUG; REPEATED_QUERY_WARNING sets the
// threshold (default 5) or turns it off (false).
import { requestFinished, requestStarted, tryGetContext } from '@ghuri/core'
import { onQuery } from './db/base'
import { globalSingleton } from './utils'

declare module '@ghuri/core' {
  interface GhuriSettings {
    /**
     * With DEBUG, warn when one request runs the same SELECT at least this many times (default 5). `false` turns the
     * warning off.
     */
    REPEATED_QUERY_WARNING?: number | false
  }
}

/** Default for `REPEATED_QUERY_WARNING`. */
export const REPEATED_QUERY_THRESHOLD = 5

interface RequestQueries {
  threshold: number
  total: number
  counts: Map<string, number>
}

const KEY = Symbol.for('ghuri.orm.repeatedQueries')
const state = globalSingleton('ghuri.orm.repeatedQueries', () => ({ connected: false, listening: false }))

function current(): RequestQueries | undefined {
  return tryGetContext()?.state.get(KEY) as RequestQueries | undefined
}

/** The warning for `record`, or null when no SELECT reached the threshold. */
export function repeatedQueryWarning(label: string, record: RequestQueries): string | null {
  const repeated = [...record.counts].filter(([, n]) => n >= record.threshold).sort((a, b) => b[1] - a[1])
  if (!repeated.length) return null
  const lines = repeated.slice(0, 3).map(([sql, n]) => {
    const text = sql.length > 300 ? `${sql.slice(0, 300)}…` : sql
    return `  ${n}× ${text}`
  })
  if (repeated.length > 3) lines.push(`  … and ${repeated.length - 3} more`)
  return [
    `${label} ran the same query several times (${record.total} queries in all):`,
    ...lines,
    'This is usually a related object read in a loop. Load it with selectRelated() or prefetchRelated(), or use ' +
      'fetchMode(FETCH_PEERS). REPEATED_QUERY_WARNING sets the threshold; false turns this warning off.',
  ].join('\n')
}

function connect(): void {
  if (state.connected) return
  state.connected = true
  requestStarted.connect(
    () => {
      const ctx = tryGetContext()
      if (!ctx?.settings.DEBUG) return
      const setting = ctx.settings.REPEATED_QUERY_WARNING
      if (setting === false || setting === 0) return
      const threshold = typeof setting === 'number' && setting > 0 ? setting : REPEATED_QUERY_THRESHOLD
      if (!state.listening) {
        state.listening = true
        onQuery((e) => {
          const record = current()
          if (!record) return
          record.total++
          if (/^\s*(WITH|SELECT)\b/i.test(e.sql))
            record.counts.set(e.sql, (record.counts.get(e.sql) ?? 0) + 1)
        })
      }
      ctx.state.set(KEY, { threshold, total: 0, counts: new Map() } satisfies RequestQueries)
    },
    { uid: 'ghuri.orm.repeatedQueries.start' },
  )
  requestFinished.connect(
    ({ request }) => {
      const ctx = tryGetContext()
      const record = current()
      if (!ctx || !record) return
      ctx.state.delete(KEY)
      const url = new URL(request.url)
      const message = repeatedQueryWarning(`${request.method} ${url.pathname}`, record)
      if (message) console.warn(message)
    },
    { uid: 'ghuri.orm.repeatedQueries.finish' },
  )
}

connect()
