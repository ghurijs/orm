// Constraint and index conditions as filters (Django's UniqueConstraint(condition=Q(...)) / CheckConstraint): compiled
// for each database, so the same model works on SQLite, D1 and Postgres. Strings stay raw SQL.
import { AppConfig, apps } from '@ghuri/core'
import { describe, expect, it } from 'vitest'
import { BooleanField, CharField, IntegerField, IntegrityError, type Manager, Model, Q } from '../src/index'
import {
  canonicalJson,
  Migration,
  MigrationWriter,
  ModelState,
  migrate,
  operations as ops,
  schemaEditorFor,
  serializeValue,
} from '../src/migrations'
import { setupTestDatabase, testBackends } from '../src/testing'

class Plan extends Model({
  owner: new CharField({ maxLength: 20 }),
  name: new CharField({ maxLength: 20, default: '' }),
  isDefault: new BooleanField({ default: false }),
  active: new BooleanField({ default: true }),
  qty: new IntegerField({ default: 0 }),
}) {
  declare static objects: Manager<Plan>
  static Meta = {
    appLabel: 'conds',
    constraints: [
      {
        type: 'unique' as const,
        fields: ['owner'],
        name: 'conds_plan_one_default',
        condition: Q({ isDefault: true }),
      },
      {
        type: 'unique' as const,
        fields: ['name'],
        name: 'conds_plan_active_name',
        condition: Q({ active: true }).and(Q.not({ name: '' })),
      },
      { type: 'check' as const, check: Q({ qty__gte: 0 }), name: 'conds_plan_qty_positive' },
    ],
    indexes: [{ fields: ['owner'], name: 'conds_plan_active_owner_idx', condition: Q({ active: true }) }],
  }
}

describe.each(testBackends())('Q conditions (%s)', (backend) => {
  it('compiles to SQL for the database and enforces it', async () => {
    const db = await setupTestDatabase({ using: backend, models: [Plan] })
    try {
      const editor = schemaEditorFor(db.connection)
      const pg = db.connection.dialect === 'postgresql'
      expect(editor.conditionSql(Plan, Q({ isDefault: true }))).toBe(
        pg ? '"is_default" = true' : '"is_default" = 1',
      )
      expect(editor.conditionSql(Plan, '"is_default" = 1')).toBe('"is_default" = 1') // raw SQL as it is

      await Plan.objects.create({ owner: 'a', isDefault: true })
      await Plan.objects.create({ owner: 'a' })
      await Plan.objects.create({ owner: 'a' })
      await Plan.objects.create({ owner: 'b', isDefault: true })
      await expect(Plan.objects.create({ owner: 'a', isDefault: true })).rejects.toBeInstanceOf(
        IntegrityError,
      )

      await Plan.objects.create({ owner: 'c', name: 'pro' })
      await Plan.objects.create({ owner: 'c', name: 'pro', active: false })
      await Plan.objects.create({ owner: 'd' }) // empty names are not unique
      await expect(Plan.objects.create({ owner: 'e', name: 'pro' })).rejects.toBeInstanceOf(IntegrityError)

      await expect(Plan.objects.create({ owner: 'f', qty: -1 })).rejects.toBeInstanceOf(IntegrityError)
    } finally {
      await db.teardown()
    }
  })
})

describe('Q conditions in migrations', () => {
  it('are written to migration files as Q(...) and imported from @ghuri/orm/migrations', () => {
    expect(serializeValue(Q({ isDefault: true }))).toBe('Q({ isDefault: true })')
    expect(serializeValue(Q({ a: 1 }).or(Q({ b: 2 })))).toBe('Q.or(Q({ a: 1 }), Q({ b: 2 }))')
    expect(serializeValue(Q.not({ name: '' }))).toBe("Q({ name: '' }).not()")
    expect(serializeValue(Q({ active: true }).and(Q.not({ name: '' })))).toBe(
      "Q.and(Q({ active: true }), Q({ name: '' }).not())",
    )
    const migration = new Migration({
      operations: [
        ops.AddConstraint({
          modelName: 'Plan',
          constraint: {
            type: 'unique',
            fields: ['owner'],
            name: 'one_default',
            condition: Q({ isDefault: true }),
          },
        }),
      ],
    })
    migration.name = '0002_one_default'
    const text = new MigrationWriter(migration, { header: '' }).asString()
    expect(text).toContain("import { Migration, operations as ops, Q } from '@ghuri/orm/migrations'")
    expect(text).toContain('condition: Q({ isDefault: true })')
  })

  it('compare by their filters, and survive the migration state', () => {
    expect(canonicalJson(Q({ a: 1, b: 2 }))).toBe(canonicalJson(Q.and(Q({ a: 1 }), Q({ b: 2 }))))
    expect(canonicalJson(Q({ a: 1 }))).not.toBe(canonicalJson(Q({ a: 2 })))
    expect(canonicalJson(Q({ a: 1 }))).not.toBe(canonicalJson(Q.not({ a: 1 })))
    expect(canonicalJson(Q({ a: 1 }).or(Q({ b: 2 })))).not.toBe(canonicalJson(Q({ a: 1 }).and(Q({ b: 2 }))))
    const state = ModelState.fromModel(Plan).clone()
    expect((state.constraints[0] as any).condition).toBeInstanceOf(Q({}).constructor)
    expect(canonicalJson(state.constraints)).toBe(canonicalJson(ModelState.fromModel(Plan).constraints))
  })
})

const tenancy = new Migration({
  initial: true,
  operations: [
    ops.CreateModel({
      name: 'Seat',
      fields: {
        id: { type: 'BigAutoField', primaryKey: true },
        team: { type: 'CharField', maxLength: 20 },
        isOwner: { type: 'BooleanField', default: false },
        level: { type: 'IntegerField', default: 0 },
      },
      options: {
        constraints: [
          { type: 'unique', fields: ['team'], name: 'condmig_one_owner', condition: Q({ isOwner: true }) },
        ],
        indexes: [{ fields: ['team'], name: 'condmig_owner_idx', condition: Q({ isOwner: true }) }],
      },
    }),
    ops.AddConstraint({
      modelName: 'Seat',
      constraint: { type: 'check', name: 'condmig_level_range', check: Q({ level__gte: 0, level__lte: 9 }) },
    }),
  ],
})
tenancy.name = '0001_initial'

class CondMigConfig extends AppConfig {
  name = 'condmig'
  override migrations = { '0001_initial': tenancy }
}

describe.each(testBackends())('Q conditions applied by migrate (%s)', (backend) => {
  it('creates and enforces them, and unapplies cleanly', async () => {
    await apps.populate([CondMigConfig])
    const db = await setupTestDatabase({ using: backend, models: [], createTables: false })
    try {
      await migrate({ appLabel: 'condmig' })
      const pg = db.connection.dialect === 'postgresql'
      const insert = (team: string, owner: boolean, level = 0) =>
        db.connection.execute(
          `INSERT INTO "condmig_seat" ("team", "is_owner", "level") VALUES ('${team}', ${pg ? owner : owner ? 1 : 0}, ${level})`,
        )
      await insert('x', true)
      await insert('x', false)
      await insert('y', true)
      await expect(insert('x', true)).rejects.toBeInstanceOf(IntegrityError)
      await expect(insert('z', false, 10)).rejects.toBeInstanceOf(IntegrityError)
      await migrate({ appLabel: 'condmig', target: 'zero' })
    } finally {
      await db.teardown()
      apps.reset()
    }
  })
})
