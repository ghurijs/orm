import { AppConfig, apps } from '@ghuri/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CASCADE,
  CharField,
  CompositePrimaryKey,
  ForeignKey,
  IntegerField,
  NotSupportedError,
} from '../src/index'
import {
  createModelClass,
  Migration,
  MigrationAutodetector,
  MigrationError,
  MigrationGraph,
  MigrationWriter,
  ModelRegistry,
  migrate,
  NonInteractiveQuestioner,
  operations as ops,
  ProjectState,
} from '../src/migrations'
import type { ModelClass } from '../src/models/types'
import { setupTestDatabase, type TestDatabase, testBackends } from '../src/testing'

type Def = { name: string; fields: Record<string, any> }

function build(defs: Def[], app = 'shop'): { state: ProjectState; live: Map<string, ModelClass> } {
  const reg = new ModelRegistry({ isolated: true })
  const models = defs.map((d) => {
    const cls = createModelClass(d.name, d.fields, { meta: { appLabel: app }, registry: reg })
    void cls._meta
    return cls
  })
  reg.checkPending()
  return {
    state: ProjectState.fromModels(models),
    live: new Map(models.map((m) => [ProjectState.key(app, m._meta.objectName), m])),
  }
}

async function diff(from: Def[], to: Def[], renames = false) {
  const a = build(from)
  const b = build(to)
  const det = new MigrationAutodetector(a.state, b.state, new NonInteractiveQuestioner({ renames }), b.live)
  return det.changes(new MigrationGraph())
}

const order = (): Def => ({ name: 'Order', fields: { reference: new CharField({ maxLength: 10 }) } })
const item = (pk: CompositePrimaryKey | null, extra: Record<string, any> = {}): Def => ({
  name: 'Item',
  fields: {
    ...(pk ? { pk } : {}),
    order: new ForeignKey('shop.Order', { onDelete: CASCADE }),
    line: new IntegerField(),
    qty: new IntegerField({ default: 1 }),
    ...extra,
  },
})

describe('makemigrations with composite primary keys', () => {
  it('writes the CompositePrimaryKey into CreateModel (no auto id)', async () => {
    const changes = await diff([], [order(), item(new CompositePrimaryKey('order', 'line'))])
    const [migration] = changes.get('shop')!
    const create = migration.operations.find((o: any) => o.name === 'Item') as any
    expect(Object.keys(create.fields)).toEqual(['pk', 'order', 'line', 'qty'])
    expect(create.fields.pk).toEqual({
      type: 'CompositePrimaryKey',
      options: { fieldNames: ['order', 'line'] },
    })
    const source = new MigrationWriter(migration, { header: null }).asString()
    expect(source).toContain("pk: { type: 'CompositePrimaryKey', fieldNames: ['order', 'line'] }")
    expect(source.slice(source.indexOf("name: 'Item'"))).not.toContain('BigAutoField')
  })

  it('detects no changes for an unchanged composite key and alters other fields normally', async () => {
    const pk = () => new CompositePrimaryKey('order', 'line')
    expect((await diff([order(), item(pk())], [order(), item(pk())])).size).toBe(0)
    const changes = await diff(
      [order(), item(pk())],
      [order(), item(pk(), { qty: new IntegerField({ default: 2 }) })],
    )
    expect(changes.get('shop')![0].operations.map((o) => o.describe())).toEqual(['Alter field qty on item'])
  })

  it('refuses to migrate to or from a composite key, or to change its members', async () => {
    const msg = /Cannot migrate shop\.Item to or from a composite primary key/
    await expect(
      diff([order(), item(null)], [order(), item(new CompositePrimaryKey('order', 'line'))]),
    ).rejects.toThrow(msg)
    await expect(
      diff([order(), item(new CompositePrimaryKey('order', 'line'))], [order(), item(null)]),
    ).rejects.toThrow(MigrationError)
    await expect(
      diff(
        [order(), item(new CompositePrimaryKey('order', 'line'))],
        [order(), item(new CompositePrimaryKey('order', 'line', 'qty'))],
      ),
    ).rejects.toThrow(msg)
  })

  it('renaming a member field updates the key (RenameField)', async () => {
    const before = item(new CompositePrimaryKey('order', 'line'))
    const after: Def = {
      name: 'Item',
      fields: {
        pk: new CompositePrimaryKey('order', 'position'),
        order: new ForeignKey('shop.Order', { onDelete: CASCADE }),
        position: new IntegerField(),
        qty: new IntegerField({ default: 1 }),
      },
    }
    const changes = await diff([order(), before], [order(), after], true)
    expect(changes.get('shop')![0].operations.map((o) => o.describe())).toEqual([
      'Rename field line on item to position',
    ])
  })
})

const named = (name: string, opts: ConstructorParameters<typeof Migration>[0]) => {
  const m = new Migration(opts)
  m.name = name
  return m
}

const cpkMigrations = {
  '0001_initial': named('0001_initial', {
    initial: true,
    operations: [
      ops.CreateModel({
        name: 'Order',
        fields: { id: { type: 'BigAutoField', primaryKey: true }, ref: { type: 'CharField', maxLength: 10 } },
      }),
      ops.CreateModel({
        name: 'Item',
        fields: {
          pk: { type: 'CompositePrimaryKey', fieldNames: ['order', 'line'] },
          order: { type: 'ForeignKey', to: 'cpk.Order', onDelete: 'CASCADE' },
          line: { type: 'IntegerField' },
          qty: { type: 'IntegerField', default: 1 },
        },
      }),
    ],
  }),
  '0002_alter': named('0002_alter', {
    dependencies: [['cpk', '0001_initial']],
    operations: [
      // SQLite rebuilds the table for a new UNIQUE column: the composite key must survive it.
      ops.AlterField({
        modelName: 'Item',
        name: 'qty',
        field: { type: 'IntegerField', default: 1, unique: true },
      }),
      ops.RenameField({ modelName: 'Item', oldName: 'line', newName: 'position' }),
      ops.AlterField({
        modelName: 'Item',
        name: 'pk',
        field: { type: 'CompositePrimaryKey', fieldNames: ['order', 'position'], verboseName: 'key' },
      }),
    ],
  }),
  '0003_bad': named('0003_bad', {
    dependencies: [['cpk', '0002_alter']],
    operations: [ops.RemoveField({ modelName: 'Item', name: 'position' })],
  }),
}

class CpkConfig extends AppConfig {
  name = 'cpk'
  override migrations = cpkMigrations
}

describe.each(testBackends())('composite primary key migrations (%s)', (backend) => {
  let db: TestDatabase
  const exec = (sql: string) => db.connection.execute(sql)
  beforeAll(async () => {
    await apps.populate([CpkConfig])
    db = await setupTestDatabase({ using: backend, models: [], createTables: false })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
    apps.reset()
  })

  it('creates, alters and renames members while keeping PRIMARY KEY (a, b)', async () => {
    await migrate({ appLabel: 'cpk', target: '0001' })
    await exec("INSERT INTO cpk_order (id, ref) VALUES (1, 'a')")
    await exec('INSERT INTO cpk_item (order_id, line, qty) VALUES (1, 1, 1)')
    await exec('INSERT INTO cpk_item (order_id, line, qty) VALUES (1, 2, 2)')
    await expect(exec('INSERT INTO cpk_item (order_id, line, qty) VALUES (1, 1, 3)')).rejects.toThrow()

    await migrate({ appLabel: 'cpk', target: '0002' })
    await expect(exec('INSERT INTO cpk_item (order_id, position, qty) VALUES (1, 1, 9)')).rejects.toThrow()
    await exec('INSERT INTO cpk_item (order_id, position, qty) VALUES (1, 3, 3)')
    const rows = (await exec('SELECT position, qty FROM cpk_item ORDER BY position')).rows
    expect(rows.map((r) => [Number(r.position), Number(r.qty)])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ])
    // Removing a member of the key is not supported.
    await expect(migrate({ appLabel: 'cpk', target: '0003' })).rejects.toThrow(NotSupportedError)
    await expect(migrate({ appLabel: 'cpk', target: '0003' })).rejects.toThrow(
      'part of the composite primary key',
    )

    await migrate({ appLabel: 'cpk', target: 'zero' })
  })
})
