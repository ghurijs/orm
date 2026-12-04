// Migrations for expression dbDefaults and GeneratedFields: makemigrations writes them into migration files,
// detects changes (and no changes), and the schema editors add, rename and refuse to alter them on live tables.
import { AppConfig, apps } from '@ghuri/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CharField,
  connections,
  DateTimeField,
  F,
  GeneratedField,
  IntegerField,
  NotSupportedError,
  Now,
  RawSQL,
  Upper,
  Value,
} from '../src/index'
import {
  createModelClass,
  fieldFromSpec,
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
import { canonicalJson } from '../src/migrations/state'
import type { ModelClass } from '../src/models/types'
import { setupTestDatabase, type TestDatabase, testBackends } from '../src/testing'
import { pgUrl, usePostgres } from './postgres-helpers'

function build(fields: Record<string, any>): { state: ProjectState; live: Map<string, ModelClass> } {
  const reg = new ModelRegistry({ isolated: true })
  const cls = createModelClass('Box', fields, { meta: { appLabel: 'shop' }, registry: reg })
  void cls._meta
  return { state: ProjectState.fromModels([cls]), live: new Map([[ProjectState.key('shop', 'Box'), cls]]) }
}

async function diff(from: Record<string, any> | null, to: Record<string, any>) {
  const a = from ? build(from) : { state: new ProjectState() }
  const b = build(to)
  const det = new MigrationAutodetector(a.state, b.state, new NonInteractiveQuestioner({}), b.live)
  return det.changes(new MigrationGraph())
}

const area = () =>
  new GeneratedField({ expression: F('w').mul(F('h')), outputField: new IntegerField(), dbPersist: true })
const box = (extra: Record<string, any> = {}) => ({
  w: new IntegerField(),
  h: new IntegerField(),
  createdAt: new DateTimeField({ dbDefault: Now() }),
  area: area(),
  ...extra,
})

describe('makemigrations with expression defaults and generated fields', () => {
  it('writes the expressions into the migration file and imports them', async () => {
    const changes = await diff(
      null,
      box({ ref: new CharField({ maxLength: 36, dbDefault: new RawSQL("'r-' || 1") }) }),
    )
    const [migration] = changes.get('shop')!
    const source = new MigrationWriter(migration, { header: null }).asString()
    expect(source).toContain("createdAt: { type: 'DateTimeField', dbDefault: Now() }")
    expect(source).toContain("expression: F('w').mul(F('h')),\n")
    expect(source).toContain("outputField: { type: 'IntegerField' },\n")
    expect(source).toContain("dbDefault: new RawSQL('\\'r-\\' || 1')")
    expect(source).toContain(
      "import { Migration, operations as ops, F, Now, RawSQL } from '@ghuri/orm/migrations'",
    )
  })

  it('rebuilds fields from their specs and detects no change for the same definitions', async () => {
    for (const f of [
      area(),
      new DateTimeField({ dbDefault: Now() }),
      new IntegerField({ dbDefault: Value(2) }),
    ]) {
      const spec = f.deconstruct()
      expect(canonicalJson(fieldFromSpec(spec as any).deconstruct())).toBe(canonicalJson(spec))
    }
    expect((await diff(box(), box())).size).toBe(0)
  })

  it('detects a changed default or generated expression', async () => {
    const changed = await diff(
      box(),
      box({ createdAt: new DateTimeField({ dbDefault: new RawSQL('now()') }) }),
    )
    expect(changed.get('shop')![0].operations.map((o) => o.describe())).toEqual([
      'Alter field createdAt on box',
    ])
    const gen = await diff(
      box(),
      box({
        area: new GeneratedField({
          expression: F('w').add(F('h')),
          outputField: new IntegerField(),
          dbPersist: true,
        }),
      }),
    )
    expect(gen.get('shop')![0].operations.map((o) => o.describe())).toEqual(['Alter field area on box'])
    // Adding a NOT NULL field with a database default needs no one-off default.
    const added = await diff(
      box(),
      box({ label: new CharField({ maxLength: 5, dbDefault: Upper(Value('x')) }) }),
    )
    expect(added.get('shop')![0].operations.map((o) => o.describe())).toEqual(['Add field label to box'])
  })

  it('refuses to serialize an expression that has no migration form', async () => {
    const { Count } = await import('../src/index')
    const m = new Migration({
      operations: [
        ops.AddField({ modelName: 'Box', name: 'n', field: { type: 'IntegerField', dbDefault: Count('*') } }),
      ],
    })
    expect(() => new MigrationWriter(m, { header: null }).asString()).toThrow(
      'Cannot serialize the expression',
    )
  })
})

const named = (name: string, opts: ConstructorParameters<typeof Migration>[0]) => {
  const m = new Migration(opts)
  m.name = name
  return m
}
const generatedSpec = (expression: any) => ({
  type: 'GeneratedField',
  expression,
  outputField: { type: 'IntegerField' },
  dbPersist: true,
})
const dbMigrations = {
  '0001_initial': named('0001_initial', {
    initial: true,
    operations: [
      ops.CreateModel({
        name: 'Box',
        fields: {
          id: { type: 'BigAutoField', primaryKey: true },
          w: { type: 'IntegerField' },
          h: { type: 'IntegerField' },
        },
      }),
      ops.RunSQL({ sql: ['INSERT INTO dbmig_box (w, h) VALUES (2, 3), (4, 5)'], reverse: [] }),
    ],
  }),
  '0002_add': named('0002_add', {
    dependencies: [['dbmig', '0001_initial']],
    operations: [
      ops.AddField({
        modelName: 'Box',
        name: 'createdAt',
        field: { type: 'DateTimeField', dbDefault: Now() },
      }),
      ops.AddField({
        modelName: 'Box',
        name: 'status',
        field: { type: 'CharField', maxLength: 10, dbDefault: 'new' },
      }),
      ops.AddField({ modelName: 'Box', name: 'area', field: generatedSpec(F('w').mul(F('h'))) }),
    ],
  }),
  '0003_alter_other': named('0003_alter_other', {
    dependencies: [['dbmig', '0002_add']],
    operations: [
      // Rebuilds the table on SQLite: the generated column must not be copied, only recomputed.
      ops.AlterField({ modelName: 'Box', name: 'w', field: { type: 'IntegerField', null: true } }),
      ops.RenameField({ modelName: 'Box', oldName: 'area', newName: 'surface' }),
      ops.AlterField({
        modelName: 'Box',
        name: 'status',
        field: { type: 'CharField', maxLength: 10, dbDefault: 'old' },
      }),
    ],
  }),
  '0004_bad': named('0004_bad', {
    dependencies: [['dbmig', '0003_alter_other']],
    operations: [
      ops.AlterField({ modelName: 'Box', name: 'surface', field: generatedSpec(F('w').add(F('h'))) }),
    ],
  }),
}

class DbMigConfig extends AppConfig {
  name = 'dbmig'
  override migrations = dbMigrations
}

type Execute = (sql: string) => Promise<{ rows: Record<string, unknown>[] }>

/** Migrate forwards through 0002–0003 on a table with rows, then refuse 0004, then back to zero. */
async function migrationScenario(execute: Execute): Promise<void> {
  const rows = async (cols: string) => (await execute(`SELECT ${cols} FROM dbmig_box ORDER BY id`)).rows
  await migrate({ appLabel: 'dbmig', target: '0002' })
  const added = await rows('created_at, status, area')
  expect(added.map((r) => [r.status, Number(r.area)])).toEqual([
    ['new', 6],
    ['new', 20],
  ])
  expect(added.every((r) => r.created_at !== null)).toBe(true)
  await execute('INSERT INTO dbmig_box (w, h) VALUES (1, 1)')
  expect((await rows('status, area')).at(-1)).toMatchObject({ status: 'new' })

  await migrate({ appLabel: 'dbmig', target: '0003' })
  await execute('UPDATE dbmig_box SET w = 10 WHERE h = 3')
  expect((await rows('surface')).map((r) => Number(r.surface))).toEqual([30, 20, 1])
  await execute('INSERT INTO dbmig_box (w, h) VALUES (1, 2)')
  expect((await rows('status')).at(-1)!.status).toBe('old')

  await expect(migrate({ appLabel: 'dbmig', target: '0004' })).rejects.toThrow(NotSupportedError)
  await expect(migrate({ appLabel: 'dbmig', target: '0004' })).rejects.toThrow(
    'Modifying GeneratedFields is not supported - the field Box.surface must be removed and re-added',
  )
  await migrate({ appLabel: 'dbmig', target: 'zero' })
  expect(await tableExists(execute)).toBe(false)
}

async function tableExists(execute: Execute): Promise<boolean> {
  try {
    await execute('SELECT 1 FROM dbmig_box')
    return true
  } catch {
    return false
  }
}

describe.each(testBackends())('migrations with expression defaults and generated fields (%s)', (backend) => {
  let db: TestDatabase
  beforeAll(async () => {
    await apps.populate([DbMigConfig])
    db = await setupTestDatabase({ using: backend, models: [], createTables: false })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
    apps.reset()
  })

  it('adds them to tables with rows, keeps them through a rebuild, and refuses to alter a generated column', async () => {
    await migrationScenario((sql) => db.connection.execute(sql))
  })
})

describe.skipIf(!pgUrl)('migrations with expression defaults and generated fields (real Postgres)', () => {
  usePostgres([])
  beforeAll(async () => {
    await apps.populate([DbMigConfig])
  })
  afterAll(() => {
    apps.reset()
  })

  it('adds them to tables with rows, keeps them through ALTERs, and refuses to alter a generated column', async () => {
    const execute: Execute = async (sql) => (await connections.get()).execute(sql)
    await migrationScenario(execute)
    // The server itself holds the definitions.
    await migrate({ appLabel: 'dbmig', target: '0003' })
    const cols = (
      await execute(
        "SELECT column_name, column_default, is_generated, generation_expression FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'dbmig_box' ORDER BY column_name",
      )
    ).rows
    const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]))
    expect(byName.created_at.column_default).toBe('CURRENT_TIMESTAMP')
    expect(byName.status.column_default).toBe("'old'::character varying")
    expect(byName.surface.is_generated).toBe('ALWAYS')
    expect(byName.surface.generation_expression).toBe('(w * h)')
    await migrate({ appLabel: 'dbmig', target: 'zero' })
  })
})
