// Migrations between bounded and unbounded DecimalFields, and big integer modes: makemigrations detects them and the
// schema editors alter live tables with rows on SQLite, PGlite, D1 (and real Postgres through TEST_DATABASE_URL).
import { AppConfig, apps } from '@ghuri/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BigIntegerField, CharField, connections, DecimalField } from '../src/index'
import {
  createModelClass,
  Migration,
  MigrationAutodetector,
  MigrationGraph,
  MigrationWriter,
  ModelRegistry,
  migrate,
  NonInteractiveQuestioner,
  operations as ops,
  ProjectState,
} from '../src/migrations'
import { setupTestDatabase, type TestDatabase, testBackends } from '../src/testing'
import { pgUrl, usePostgres } from './postgres-helpers'

function state(fields: Record<string, any>) {
  const reg = new ModelRegistry({ isolated: true })
  const cls = createModelClass('Item', fields, { meta: { appLabel: 'shop' }, registry: reg })
  void cls._meta
  return { state: ProjectState.fromModels([cls]), live: new Map([[ProjectState.key('shop', 'Item'), cls]]) }
}
async function diff(from: Record<string, any>, to: Record<string, any>) {
  const a = state(from)
  const b = state(to)
  const det = new MigrationAutodetector(a.state, b.state, new NonInteractiveQuestioner({}), b.live)
  return det.changes(new MigrationGraph())
}
const item = (total: DecimalField<any>, count = new BigIntegerField()) => ({
  name: new CharField({ maxLength: 10 }),
  total,
  count,
})

describe('makemigrations with unbounded decimals and big integer modes', () => {
  it('detects bounded ↔ unbounded and mode changes, and writes them', async () => {
    const bounded = () => new DecimalField({ maxDigits: 20, decimalPlaces: 2 })
    const unbounded = () => new DecimalField({ maxDigits: null, decimalPlaces: null })
    expect((await diff(item(unbounded()), item(unbounded()))).size).toBe(0)
    const toUnbounded = await diff(item(bounded()), item(unbounded()))
    const [m] = toUnbounded.get('shop')!
    expect(m.operations.map((o) => o.describe())).toEqual(['Alter field total on item'])
    expect(new MigrationWriter(m, { header: null }).asString()).toContain(
      "field: { type: 'DecimalField', maxDigits: null, decimalPlaces: null }",
    )
    // `new DecimalField()` (numeric(20, 2)) is not the unbounded field.
    expect((await diff(item(new DecimalField()), item(unbounded()))).size).toBe(1)
    const mode = await diff(item(unbounded()), item(unbounded(), new BigIntegerField({ mode: 'bigint' })))
    expect(new MigrationWriter(mode.get('shop')![0], { header: null }).asString()).toContain(
      "field: { type: 'BigIntegerField', mode: 'bigint' }",
    )
  })
})

const named = (name: string, opts: ConstructorParameters<typeof Migration>[0]) => {
  const m = new Migration(opts)
  m.name = name
  return m
}
const numMigrations = {
  '0001_initial': named('0001_initial', {
    initial: true,
    operations: [
      ops.CreateModel({
        name: 'Item',
        fields: {
          id: { type: 'BigAutoField', primaryKey: true },
          total: { type: 'DecimalField', maxDigits: 10, decimalPlaces: 2 },
          count: { type: 'BigIntegerField' },
        },
      }),
      ops.RunSQL({
        sql: ['INSERT INTO nummig_item (total, count) VALUES (12.5, 1), (-3.25, 9007199254740993)'],
        reverse: [],
      }),
    ],
  }),
  '0002_unbounded': named('0002_unbounded', {
    dependencies: [['nummig', '0001_initial']],
    operations: [
      ops.AlterField({
        modelName: 'Item',
        name: 'total',
        field: { type: 'DecimalField', maxDigits: null, decimalPlaces: null },
      }),
      ops.AlterField({
        modelName: 'Item',
        name: 'count',
        field: { type: 'BigIntegerField', mode: 'bigint' },
      }),
    ],
  }),
  '0003_bounded': named('0003_bounded', {
    dependencies: [['nummig', '0002_unbounded']],
    operations: [
      ops.AlterField({
        modelName: 'Item',
        name: 'total',
        field: { type: 'DecimalField', maxDigits: 12, decimalPlaces: 3 },
      }),
    ],
  }),
}
class NumMigConfig extends AppConfig {
  name = 'nummig'
  override migrations = numMigrations
}

type Execute = (sql: string) => Promise<{ rows: Record<string, unknown>[] }>

async function scenario(execute: Execute, pg: boolean): Promise<void> {
  const totals = async () =>
    (await execute('SELECT CAST(total AS TEXT) AS t, CAST(count AS TEXT) AS c FROM nummig_item ORDER BY id'))
      .rows
  const columnType = async () =>
    pg
      ? (
          await execute(
            "SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute WHERE attrelid = 'nummig_item'::regclass AND attname = 'total'",
          )
        ).rows[0].t
      : ((await execute("SELECT type AS t FROM pragma_table_info('nummig_item') WHERE name = 'total'"))
          .rows[0].t as string)
  await migrate({ appLabel: 'nummig', target: '0001' })
  expect(await columnType()).toBe(pg ? 'numeric(10,2)' : 'decimal(10, 2)')
  await migrate({ appLabel: 'nummig', target: '0002' })
  expect(await columnType()).toBe(pg ? 'numeric' : 'decimal')
  expect((await totals()).map((r) => [Number(r.t), r.c])).toEqual([
    [12.5, '1'],
    [-3.25, '9007199254740993'],
  ])
  await execute(
    pg
      ? "INSERT INTO nummig_item (total, count) VALUES ('123456789012345678901234.5', 1)"
      : 'INSERT INTO nummig_item (total, count) VALUES (123456789012.345, 1)',
  )
  if (pg) expect((await totals()).at(-1)!.t).toBe('123456789012345678901234.5')
  if (pg) await execute('DELETE FROM nummig_item WHERE total > 1000000')
  await migrate({ appLabel: 'nummig', target: '0003' })
  expect(await columnType()).toBe(pg ? 'numeric(12,3)' : 'decimal(12, 3)')
  expect((await totals()).slice(0, 2).map((r) => Number(r.t))).toEqual([12.5, -3.25])
  await migrate({ appLabel: 'nummig', target: 'zero' })
}

describe.each(testBackends())('migrations of unbounded decimals (%s)', (backend) => {
  let db: TestDatabase
  beforeAll(async () => {
    await apps.populate([NumMigConfig])
    db = await setupTestDatabase({ using: backend, models: [], createTables: false })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
    apps.reset()
  })

  it('alters bounded → unbounded → bounded on a table with rows', async () => {
    await scenario((sql) => db.connection.execute(sql), backend === 'pglite')
  })
})

describe.skipIf(!pgUrl)('migrations of unbounded decimals (real Postgres)', () => {
  usePostgres([])
  beforeAll(async () => {
    await apps.populate([NumMigConfig])
  })
  afterAll(() => {
    apps.reset()
  })

  it('alters bounded → unbounded → bounded on a table with rows', async () => {
    await scenario(async (sql) => (await connections.get()).execute(sql), true)
  })
})
