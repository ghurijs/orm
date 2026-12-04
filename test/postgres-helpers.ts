// A real Postgres server for the tests that need real concurrency (PGlite and SQLite have one connection, so
// statements never overlap). Set `TEST_DATABASE_URL=postgres://…/something_test`: the database must exist and its
// name must end in `_test`. Every `usePostgres()` block works in a schema of its own (created, put first on the
// search_path of every pooled connection, dropped afterwards), so test files can run in parallel on one database.
import { createContext, setGlobalContext, tryGetContext } from '@ghuri/core'
import { afterAll, beforeAll } from 'vitest'
import { connections, modelRegistry, postgres } from '../src/index'
import type { ModelClass } from '../src/models/types'
import { createTablesForModels } from '../src/testing'

export const pgUrl = process.env.TEST_DATABASE_URL

/** Connect the default alias to `TEST_DATABASE_URL` for a describe block and create tables for `models`. */
let schemas = 0

export function usePostgres(models: ModelClass[], opts: { max?: number } = {}): void {
  let conn: any
  let restore: () => void = () => {}
  const schema = `ghuri_test_${process.pid}_${++schemas}_${Math.random().toString(36).slice(2, 8)}`

  beforeAll(async () => {
    const name = new URL(pgUrl as string).pathname.replace(/^\//, '')
    if (!/_test$/.test(name))
      throw new Error(`TEST_DATABASE_URL must name a database ending in _test (got '${name}').`)
    // As setupTestDatabase() does: relations named by string resolve through the registry.
    for (const m of models) modelRegistry.register(m._meta.appLabel, m)
    modelRegistry.resolvePending()
    conn = await postgres({
      url: pgUrl as string,
      max: opts.max ?? 8,
      driverOptions: { connection: { search_path: schema } },
    }).connect({})
    conn.alias = 'default'
    await conn.executeScript(`CREATE SCHEMA "${schema}"`)
    const config = {
      vendor: conn.vendor,
      dialect: conn.dialect,
      connect: () => conn,
      options: { test: true },
    }
    const ctx = tryGetContext()
    if (ctx) {
      const previous = ctx.settings.DATABASES
      ctx.settings.DATABASES = { ...(previous ?? {}), default: config as any }
      restore = () => {
        ctx.settings.DATABASES = previous as any
      }
    } else {
      setGlobalContext(
        createContext({
          env: {},
          settings: { SECRET_KEY: 'x', DATABASES: { default: config as any } } as any,
        }),
      )
      restore = () => setGlobalContext(undefined)
    }
    connections.reset('default')
    await createTablesForModels(conn, models)
  }, 30_000)

  afterAll(async () => {
    connections.reset('default')
    await conn?.executeScript(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await conn?.close()
    restore()
  })
}
