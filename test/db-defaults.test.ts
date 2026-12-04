// Database defaults that are expressions (Django 5.0's db_default) and generated columns (GeneratedField), on SQLite,
// PGlite and D1: DDL, INSERT with DEFAULT (or the default expression on SQLite/D1), read-back with RETURNING, and
// generated columns left out of every write.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  CharField,
  captureQueries,
  connections,
  DatabaseDefault,
  DateTimeField,
  F,
  FieldError,
  GeneratedField,
  IntegerField,
  NotSupportedError,
  Now,
  RawSQL,
  Value,
} from '../src/index'
import { PostgresSchemaEditor, SqliteSchemaEditor, schemaEditorFor } from '../src/migrations'
import { setupTestDatabase, type TestDatabase, testBackends } from '../src/testing'
import { Event, LineItem, LiteToken, Measure, PgToken } from './db-defaults-models'
import { pgUrl, usePostgres } from './postgres-helpers'

const writes = (queries: Array<{ sql: string }>) =>
  queries.map((q) => q.sql).filter((s) => /^(INSERT|UPDATE) /i.test(s))

describe('DDL', () => {
  const sqlite = new SqliteSchemaEditor(null, { collectOnly: true })
  const pg = new PostgresSchemaEditor(null, { collectOnly: true })

  it('writes an expression dbDefault as DEFAULT (…) and a plain one as a literal', () => {
    expect(pg.tableSql(Event)).toContain(
      '"created_at" timestamp with time zone NOT NULL DEFAULT (CURRENT_TIMESTAMP)',
    )
    expect(sqlite.tableSql(Event)).toContain(
      `"created_at" text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    )
    expect(pg.tableSql(Event)).toContain(`"status" varchar(20) NOT NULL DEFAULT 'new'`)
    // Parameters are inlined: DDL takes no bound parameters.
    expect(sqlite.tableSql(Event)).toContain('"priority" integer NOT NULL DEFAULT (3)')
    expect(pg.tableSql(Event)).toContain('"priority" integer NOT NULL DEFAULT (CAST(3 AS bigint))')
    expect(pg.tableSql(PgToken)).toContain('"key" uuid NOT NULL PRIMARY KEY DEFAULT (gen_random_uuid())')
  })

  it('writes a GeneratedField as GENERATED ALWAYS AS (…) STORED / VIRTUAL', () => {
    expect(pg.tableSql(LineItem)).toContain(
      '"total_cents" integer GENERATED ALWAYS AS (("price_cents" * "quantity")) STORED',
    )
    expect(sqlite.tableSql(LineItem)).toContain(
      '"label" varchar(20) GENERATED ALWAYS AS (UPPER("sku")) STORED',
    )
    expect(sqlite.tableSql(Measure)).toContain('GENERATED ALWAYS AS (("width_mm" * "height_mm")) VIRTUAL')
    expect(() => pg.tableSql(Measure)).toThrow('PostgreSQL does not support non-persisted GeneratedFields.')
  })

  it('checks its arguments', () => {
    expect(() => new DateTimeField({ dbDefault: F('x') })).toThrow(
      'dbDefault cannot refer to columns or contain aggregates.',
    )
    const base = { expression: F('a'), outputField: new IntegerField(), dbPersist: true }
    expect(() => new GeneratedField({ ...base, dbPersist: undefined as any })).toThrow(
      'GeneratedField.dbPersist must be true or false.',
    )
    expect(() => new GeneratedField({ ...base, expression: 'a' as any })).toThrow('requires an expression')
    expect(() => new GeneratedField({ ...base, outputField: undefined as any })).toThrow(
      'requires an outputField',
    )
    expect(() => new GeneratedField({ ...base, default: 1 } as any)).toThrow('cannot have a default')
    expect(() => new GeneratedField({ ...base, dbDefault: 1 } as any)).toThrow(
      'cannot have a database default',
    )
  })
})

describe.each(testBackends())('database defaults and generated fields (%s)', (backend) => {
  const pg = backend === 'pglite'
  const Token = (pg ? PgToken : LiteToken) as typeof PgToken
  let db: TestDatabase
  beforeAll(async () => {
    db = await setupTestDatabase({
      using: backend,
      models: [Event, Token, LineItem, ...(pg ? [] : [Measure])],
    })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
  })
  beforeEach(async () => {
    await db.flush()
  })

  it('leaves dbDefault fields to the database and reads the values back in the INSERT', async () => {
    const before = Date.now() - 2000
    const e = new Event()
    expect(e.createdAt).toBeInstanceOf(DatabaseDefault)
    expect(e.status).toBeInstanceOf(DatabaseDefault)
    const [, queries] = await captureQueries(() => e.save())
    expect(queries).toHaveLength(1)
    const [sql] = writes(queries)
    if (pg) expect(sql).toMatch(/VALUES \(\$1, DEFAULT, DEFAULT, DEFAULT, DEFAULT\)/)
    else expect(sql).toContain("strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
    expect(sql).toMatch(/RETURNING "id", "created_at", "status", "priority", "code"$/)
    expect(e.pk).toEqual(expect.any(Number))
    expect(e.createdAt).toBeInstanceOf(Date)
    expect(e.createdAt.getTime()).toBeGreaterThan(before)
    expect([e.status, e.priority, e.code]).toEqual(['new', 3, 'ev-x'])
    const stored = await Event.objects.get({ pk: e.pk })
    expect(stored.createdAt.getTime()).toBe(e.createdAt.getTime())
    expect(stored.status).toBe('new')
  })

  it('writes explicit values over the database default', async () => {
    const at = new Date('2024-05-01T10:00:00.000Z')
    const e = await Event.objects.create({ createdAt: at, status: 'done', priority: 9 })
    expect([e.createdAt.getTime(), e.status, e.priority, e.code]).toEqual([at.getTime(), 'done', 9, 'ev-x'])
    const stored = await Event.objects.get({ pk: e.pk })
    expect([stored.status, stored.priority]).toEqual(['done', 9])
  })

  it('lets the database generate the primary key (no NULL id, no UPDATE first)', async () => {
    const t = new Token({ name: 'a' })
    expect(t.pk).toBeInstanceOf(DatabaseDefault)
    const [, queries] = await captureQueries(() => t.save())
    expect(writes(queries)).toHaveLength(1)
    expect(writes(queries)[0]).toMatch(/^INSERT /)
    expect(typeof t.pk).toBe('string')
    expect(String(t.pk).length).toBeGreaterThanOrEqual(32)
    const u = await Token.objects.create({ name: 'b' })
    expect(u.pk).not.toBe(t.pk)
    expect((await Token.objects.get({ pk: t.pk })).name).toBe('a')
    // An explicit key is used as given.
    const key = pg ? '0190a6f6-6c1e-7c3e-9c39-6a2f7f0c1a2b' : 'abc'
    expect((await Token.objects.create({ key, name: 'c' })).pk).toBe(key)
  })

  it('skips fields left to the database in fullClean() unique checks, and still catches duplicates', async () => {
    // The primary key is unique and filled by the database: nothing to check before the INSERT.
    const t = new Token({ name: 'a' })
    expect(t.key).toBeInstanceOf(DatabaseDefault)
    await expect(t.fullClean()).resolves.toBeUndefined()
    await t.save()
    const dup = new Token({ key: t.key, name: 'b' })
    await expect(dup.fullClean()).rejects.toThrow(/already exists/)
  })

  it('reads defaults and generated columns back after bulkCreate() and upsert()', async () => {
    const events = await Event.objects.bulkCreate([new Event(), new Event({ status: 'x', priority: 1 })])
    expect(events.map((e) => [e.status, e.priority])).toEqual([
      ['new', 3],
      ['x', 1],
    ])
    expect(events.every((e) => e.createdAt instanceof Date && typeof e.pk === 'number')).toBe(true)

    const tokens = await Token.objects.bulkCreate([new Token({ name: 'a' }), new Token({ name: 'b' })])
    expect(tokens.every((t) => typeof t.pk === 'string')).toBe(true)
    expect(new Set(tokens.map((t) => t.pk)).size).toBe(2)

    const items = await LineItem.objects.bulkCreate([
      new LineItem({ sku: 'ab', priceCents: 250, quantity: 2 }),
      new LineItem({ sku: 'cd', priceCents: 100 }),
    ])
    expect(items.map((i) => [i.totalCents, i.label])).toEqual([
      [500, 'AB'],
      [100, 'CD'],
    ])

    const up = await LineItem.objects.upsert(
      { id: items[0].pk, sku: 'ab', priceCents: 300, quantity: 2 },
      { conflict: 'pk', update: ['priceCents'] },
    )
    expect(up!.totalCents).toBe(600)
  })

  it('computes generated columns, never writes them, and reads them back after save()', async () => {
    const item = await LineItem.objects.create({ sku: 'ab', priceCents: 250, quantity: 2 })
    expect([item.totalCents, item.label]).toEqual([500, 'AB'])
    item.quantity = 3
    item.totalCents = 1 // ignored: the database computes it
    const [, queries] = await captureQueries(() => item.save())
    expect(queries).toHaveLength(1)
    expect(writes(queries)[0]).not.toContain('"total_cents" =')
    expect(writes(queries)[0]).toMatch(/RETURNING "total_cents", "label"$/)
    expect(item.totalCents).toBe(750)

    await LineItem.objects.filter({ pk: item.pk }).update({ priceCents: F('priceCents').add(50) })
    await item.refreshFromDb()
    expect(item.totalCents).toBe(900)
    expect(await LineItem.objects.filter({ totalCents__gte: 900 }).count()).toBe(1)
    expect(await LineItem.objects.values('label', 'totalCents').fetch()).toEqual([
      { label: 'AB', totalCents: 900 },
    ])
  })

  it('refuses to write a generated field', async () => {
    const item = await LineItem.objects.create({ sku: 'ab', priceCents: 1 })
    await expect(LineItem.objects.all().update({ totalCents: 5 })).rejects.toThrow(FieldError)
    await expect(LineItem.objects.all().update({ totalCents: 5 })).rejects.toThrow(
      "Cannot update the generated field 'totalCents'",
    )
    await expect(LineItem.objects.bulkUpdate([item], ['totalCents'])).rejects.toThrow(
      "bulkUpdate() cannot be used with generated fields ('totalCents').",
    )
    await expect(item.save({ updateFields: ['totalCents'] })).rejects.toThrow('generated fields: totalCents')
    await expect(
      LineItem.objects.upsert(
        { id: item.pk, sku: 'x', priceCents: 1 },
        { conflict: 'pk', update: ['totalCents'] },
      ),
    ).rejects.toThrow('upsert() cannot be used with generated fields in update.')
  })

  it('resets a field to its database default with update({ f: new DatabaseDefault() })', async () => {
    const e = await Event.objects.create({ status: 'done', priority: 8 })
    await Event.objects
      .filter({ pk: e.pk })
      .update({ status: new DatabaseDefault(), priority: new DatabaseDefault() })
    const stored = await Event.objects.get({ pk: e.pk })
    expect([stored.status, stored.priority]).toEqual(['new', 3])
  })

  it.skipIf(pg)('supports virtual generated columns on SQLite and D1', async () => {
    const m = await Measure.objects.create({ widthMm: 20, heightMm: 30 })
    expect(m.areaMm2).toBe(600)
    m.widthMm = 10
    await m.save()
    expect(m.areaMm2).toBe(300)
    expect(await Measure.objects.filter({ areaMm2: 300 }).count()).toBe(1)
  })

  it('keeps raw SQL defaults per dialect', async () => {
    // A RawSQL default is written as given; it is up to the app to pick SQL its database understands.
    expect(new CharField({ maxLength: 5, dbDefault: new RawSQL("'x'") }).dbDefault).toBeInstanceOf(RawSQL)
    expect(new IntegerField({ dbDefault: Value(1) }).hasDbDefault()).toBe(true)
    expect(new DateTimeField({ dbDefault: Now() }).getDefault()).toBeInstanceOf(DatabaseDefault)
  })
})

describe.skipIf(!pgUrl)('database defaults and generated fields (real Postgres)', () => {
  usePostgres([Event, PgToken, LineItem])

  beforeEach(async () => {
    await Event.objects.all().delete()
    await PgToken.objects.all().delete()
    await LineItem.objects.all().delete()
  })

  const execute = async (sql: string) => (await connections.get()).execute(sql)

  it('lets the server apply expression defaults, also to rows written by raw SQL', async () => {
    const e = await Event.objects.create({})
    expect(e.createdAt).toBeInstanceOf(Date)
    expect([e.status, e.priority, e.code]).toEqual(['new', 3, 'ev-x'])
    await execute("INSERT INTO dbdef_event (name) VALUES ('raw')")
    const raw = await Event.objects.get({ name: 'raw' })
    expect(raw.createdAt).toBeInstanceOf(Date)
    expect([raw.status, raw.priority, raw.code]).toEqual(['new', 3, 'ev-x'])
    const [d] = (
      await execute(
        "SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'dbdef_event' AND column_name = 'created_at'",
      )
    ).rows
    expect(d.column_default).toBe('CURRENT_TIMESTAMP')
  })

  it('generates primary keys on the server (gen_random_uuid()) and reads them back', async () => {
    const [a, b] = await Promise.all([
      PgToken.objects.create({ name: 'a' }),
      PgToken.objects.create({ name: 'b' }),
    ])
    expect(a.pk).toMatch(/^[0-9a-f-]{36}$/)
    expect(a.pk).not.toBe(b.pk)
    const bulk = await PgToken.objects.bulkCreate([new PgToken({ name: 'c' }), new PgToken({ name: 'd' })])
    expect(bulk.every((t) => /^[0-9a-f-]{36}$/.test(String(t.pk)))).toBe(true)
    expect(await PgToken.objects.count()).toBe(4)
  })

  it('computes generated columns on the server and reads them back after every write', async () => {
    const item = await LineItem.objects.create({ sku: 'ab', priceCents: 250, quantity: 2 })
    expect([item.totalCents, item.label]).toEqual([500, 'AB'])
    item.quantity = 4
    await item.save()
    expect(item.totalCents).toBe(1000)
    await execute(`UPDATE dbdef_lineitem SET price_cents = 300 WHERE id = ${item.pk}`)
    await item.refreshFromDb()
    expect(item.totalCents).toBe(1200)
    await expect(execute(`UPDATE dbdef_lineitem SET total_cents = 1 WHERE id = ${item.pk}`)).rejects.toThrow()
    const [g] = (
      await execute(
        "SELECT is_generated, generation_expression FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'dbdef_lineitem' AND column_name = 'total_cents'",
      )
    ).rows
    expect(g).toEqual({ is_generated: 'ALWAYS', generation_expression: '(price_cents * quantity)' })
  })

  it('refuses a non-persisted generated column on Postgres', async () => {
    const editor = schemaEditorFor(await connections.get())
    await expect(editor.createModel(Measure)).rejects.toThrow(NotSupportedError)
  })
})
