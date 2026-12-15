// Unbounded DecimalField (Postgres `numeric`) and 64-bit integer modes ('number' | 'bigint' | 'string') on SQLite,
// PGlite and D1 (and real Postgres through TEST_DATABASE_URL, where postgres.js parses int8 and numeric).
import { ValidationError } from '@ghuri/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  Avg,
  BigIntegerField,
  Count,
  connections,
  DataError,
  DecimalField,
  F,
  getDrizzle,
  Max,
  Min,
  Sum,
  Value,
} from '../src/index'
import { dumpData, loadData, PostgresSchemaEditor, SqliteSchemaEditor } from '../src/migrations'
import { setupTestDatabase, type TestDatabase, testBackends } from '../src/testing'
import { Board, Counter, Hit, Ledger, numericModels } from './numeric-models'
import { pgUrl, usePostgres } from './postgres-helpers'

const BIG = 9_007_199_254_740_993n // 2^53 + 1: not a safe JS integer
const INT64_MAX = 9_223_372_036_854_775_807n
const INT64_MIN = -9_223_372_036_854_775_808n
const HUGE = '123456789012345678901234.123456789'

describe('DecimalField and BigIntegerField definitions', () => {
  const sqlite = new SqliteSchemaEditor(null, { collectOnly: true })
  const pg = new PostgresSchemaEditor(null, { collectOnly: true })

  it('makes an unbounded numeric from maxDigits: null, decimalPlaces: null', () => {
    expect(pg.tableSql(Ledger)).toContain('"amount" numeric NOT NULL')
    expect(pg.tableSql(Ledger)).toContain('"price" numeric(30, 4) NULL')
    expect(sqlite.tableSql(Ledger)).toContain('"amount" decimal NOT NULL')
    // Left out entirely: the old numeric(20, 2), so existing models and migrations keep their meaning.
    expect(new DecimalField().dbType('postgresql')).toBe('numeric(20, 2)')
    expect(new DecimalField({ maxDigits: null, decimalPlaces: null }).deconstruct().options).toEqual({
      maxDigits: null,
      decimalPlaces: null,
    })
    expect(() => new DecimalField({ maxDigits: null, decimalPlaces: 2 })).toThrow(
      'set both maxDigits and decimalPlaces to null',
    )
  })

  const saved = (f: DecimalField<any>, v: unknown, d: 'sqlite' | 'postgresql' = 'postgresql') =>
    f.dbSaveParam(v, d).render(d).params[0]

  it('rounds bounded decimals on save as strings, half away from zero, without floats', () => {
    const f = new DecimalField({ maxDigits: 30, decimalPlaces: 4 })
    expect(saved(f, '1.23455')).toBe('1.2346')
    expect(saved(f, '-0.00005')).toBe('-0.0001')
    expect(saved(f, '9.99995')).toBe('10.0000')
    expect(saved(f, '2.675')).toBe('2.6750')
    expect(saved(f, '123456789012345678901.234567')).toBe('123456789012345678901.2346')
    const u = new DecimalField({ maxDigits: null, decimalPlaces: null })
    expect(saved(u, HUGE)).toBe(HUGE)
    expect(saved(u, '+1.50')).toBe('1.50')
    expect(u.fromDb(1e-18, 'sqlite')).toBe('0.000000000000000001')
    expect(u.fromDb(0.1 + 0.2, 'sqlite')).toBe('0.3')
    // SQLite/D1 keep 15 significant digits: saving more is refused, not rounded.
    expect(saved(u, '123456789012.345', 'sqlite')).toBe('123456789012.345')
    expect(() => saved(u, '1234567890123.4567', 'sqlite')).toThrow(DataError)
  })

  it('normalises decimals, trims JS floats to their 15 digits, and rejects NaN / Infinity (review 4, 10, 11)', () => {
    const u = new DecimalField({ maxDigits: null, decimalPlaces: null })
    const b = new DecimalField({ maxDigits: 10, decimalPlaces: 2 })
    expect(u.toPython('007.50')).toBe('7.50')
    expect(u.toPython('-0.00')).toBe('0.00')
    expect(u.toPython('5.')).toBe('5')
    expect(u.toPython('.5')).toBe('0.5')
    expect(u.toPython('1e-7')).toBe('0.0000001')
    expect(u.toPython(1.1 * 1.1)).toBe('1.21')
    expect(saved(u, 1.1 * 1.1, 'sqlite')).toBe('1.21')
    expect(u.getPrepValue(0.1 + 0.2)).toBe('0.3')
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 'NaN', 'abc']) {
      expect(() => b.toPython(bad)).toThrow('value must be a decimal number')
      expect(() => saved(b, bad)).toThrow('value must be a decimal number')
    }
    // Lookups compare the value as given: no rounding to decimalPlaces, no 15-digit error (review 8, 9).
    expect(b.getPrepValue('9.995')).toBe('9.995')
    expect(b.getPrepValue(9.995)).toBe('9.995')
    expect(b.toDb('999999999999999999.99')).toBe('999999999999999999.99')
  })

  it('validates and converts big integers by mode', () => {
    const big = new BigIntegerField({ mode: 'bigint' })
    const str = new BigIntegerField({ mode: 'string' })
    const num = new BigIntegerField()
    expect(big.toPython('9007199254740993')).toBe(BIG)
    expect(str.toPython(BIG)).toBe('9007199254740993')
    expect(big.toDb(BIG)).toBe('9007199254740993')
    expect(big.toDb(5n)).toBe(5)
    expect(() => big.dbSaveParam(INT64_MAX + 1n, 'sqlite')).toThrow('out of range for a 64-bit integer')
    // Lookups compare any value; only saving refuses.
    expect(big.toDb(INT64_MAX + 1n)).toBe('9223372036854775808')
    expect(() => num.dbSaveParam(Number(BIG), 'postgresql')).toThrow(DataError)
    expect(() => num.fromDb('9007199254740993')).toThrow(/beyond Number.MAX_SAFE_INTEGER/)
    expect(num.fromDb(42n)).toBe(42)
    expect(new BigIntegerField({ mode: 'bigint' }).deconstruct().options).toEqual({ mode: 'bigint' })
    expect(new BigIntegerField().deconstruct().options).toEqual({})
    expect(() => new BigIntegerField({ mode: 'int64' as any })).toThrow(
      "mode must be 'number', 'bigint' or 'string'",
    )
  })
})

describe.each(testBackends())('unbounded decimals and 64-bit integers (%s)', (backend) => {
  const pg = backend === 'pglite'
  let db: TestDatabase
  beforeAll(async () => {
    db = await setupTestDatabase({ using: backend, models: numericModels })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
  })
  beforeEach(async () => {
    await db.flush()
  })

  it('stores unbounded decimals exactly (Postgres) or to 15 digits (SQLite/D1), filters, orders and sums them', async () => {
    for (const [name, amount] of [
      ['a', '10'],
      ['b', '9.5'],
      ['c', '-1.25'],
      ['d', '100.001'],
      ['e', '0.1'],
      ['f', '0.2'],
    ])
      await Ledger.objects.create({ name, amount })
    expect(await Ledger.objects.orderBy('amount').valuesList('name', { flat: true }).fetch()).toEqual([
      'c',
      'e',
      'f',
      'b',
      'a',
      'd',
    ])
    expect(await Ledger.objects.filter({ amount__gt: '9.5' }).count()).toBe(2)
    expect(await Ledger.objects.filter({ amount: '100.001' }).count()).toBe(1)
    const totals = await Ledger.objects.filter({ name__in: ['e', 'f'] }).aggregate({
      sum: Sum('amount'),
      avg: Avg('amount'),
      min: Min('amount'),
      max: Max('amount'),
    })
    expect(Number(totals.sum)).toBe(0.3)
    expect(totals.sum).toMatch(/^0\.30*$/)
    expect(Number(totals.avg)).toBe(0.15)
    expect([totals.min, totals.max]).toEqual(['0.1', '0.2'])

    const exact = await Ledger.objects.create({ name: 'x', amount: '123456789012.345' })
    expect((await Ledger.objects.get({ pk: exact.pk })).amount).toBe('123456789012.345')
    if (pg) {
      const huge = await Ledger.objects.create({
        name: 'h',
        amount: HUGE,
        price: '123456789012345678901.234567',
      })
      const back = await Ledger.objects.get({ pk: huge.pk })
      expect(back.amount).toBe(HUGE)
      expect(back.price).toBe('123456789012345678901.2346')
      expect(
        (await Ledger.objects.get({ pk: (await Ledger.objects.create({ name: 's', amount: '1.50' })).pk }))
          .amount,
      ).toBe('1.50')
    } else {
      await expect(Ledger.objects.create({ name: 'h', amount: HUGE })).rejects.toThrow(DataError)
      expect(await Ledger.objects.filter({ name: 'h' }).count()).toBe(0)
    }
  })

  it('validates decimals with fullClean()', async () => {
    const ok = new Ledger({ name: 'v', amount: pg ? HUGE : '12345.678', price: '1.5' })
    await ok.fullClean()
    expect(ok.price).toBe('1.5')
    const bad = new Ledger({ name: 'v', amount: '1', price: '1.23456' })
    await expect(bad.fullClean()).rejects.toThrow(ValidationError)
  })

  it('keeps 64-bit values exact in bigint and string mode: keys, filters, ordering, aggregates', async () => {
    const auto = await Counter.objects.create({ views: 5n })
    expect(typeof auto.pk).toBe('bigint')
    const big = await Counter.objects.create({ id: BIG, views: INT64_MAX, label: '-9223372036854775808' })
    expect(big.pk).toBe(BIG)
    const got = await Counter.objects.get({ pk: BIG })
    expect([got.id, got.views, got.label]).toEqual([BIG, INT64_MAX, '-9223372036854775808'])
    expect(await Counter.objects.filter({ views__gt: BIG }).count()).toBe(1)
    expect(await Counter.objects.filter({ label: INT64_MIN }).count()).toBe(1)
    expect(await Counter.objects.filter({ pk__in: [BIG, 999n] }).count()).toBe(1)
    expect((await Counter.objects.orderBy('-views').first())!.pk).toBe(BIG)
    expect(await Counter.objects.values('id', 'views', 'label').filter({ pk: BIG }).fetch()).toEqual([
      { id: BIG, views: INT64_MAX, label: '-9223372036854775808' },
    ])
    const agg = await Counter.objects.aggregate({ max: Max('views'), min: Min('id'), maxId: Max('id') })
    expect(agg).toEqual({ max: INT64_MAX, min: auto.pk, maxId: BIG })
    expect(await Counter.objects.filter({ pk: auto.pk }).aggregate({ sum: Sum('views') })).toEqual({
      sum: 5n,
    })
    const annotated = await Counter.objects.annotate({ top: F('views') }).get({ pk: BIG })
    expect((annotated as any).top).toBe(INT64_MAX)

    await Counter.objects.filter({ pk: BIG }).update({ views: F('views').sub(1) })
    await got.refreshFromDb()
    expect(got.views).toBe(INT64_MAX - 1n)
    got.views = BIG
    await got.save()
    expect((await Counter.objects.get({ pk: BIG })).views).toBe(BIG)
  })

  it('follows a foreign key to a bigint primary key (joins, prefetch, cascades, bulk writes)', async () => {
    const c = await Counter.objects.create({ id: BIG })
    await Hit.objects.bulkCreate([new Hit({ counter: c }), new Hit({ counter: c, n: 2 })])
    const hit = await Hit.objects.selectRelated('counter').first()
    expect(hit!.counterId).toBe(BIG)
    expect((await hit!.counter).pk).toBe(BIG)
    const [withHits] = await Counter.objects.prefetchRelated('hitSet').fetch()
    expect((await withHits.hitSet.all()).length).toBe(2)
    expect(await Hit.objects.filter({ counter__views: 0n }).count()).toBe(2)
    const made = await Counter.objects.bulkCreate([new Counter({ views: 1n }), new Counter({ views: 2n })])
    expect(made.every((m) => typeof m.pk === 'bigint')).toBe(true)
    const up = await Counter.objects.upsert(
      { id: BIG, views: 7n },
      { conflict: 'pk', update: { views: F('views').add(F('views')).add(7) }, returning: ['views'] },
    )
    expect(up).toEqual({ views: 7n })
    expect((await Counter.objects.inBulk([BIG])).get(BIG)!.views).toBe(7n)
    const [deleted] = await Counter.objects.filter({ pk: BIG }).delete()
    expect(deleted).toBe(3)
    expect(await Hit.objects.count()).toBe(0)
  })

  it('refuses unsafe values in number mode, and validates the 64-bit range with fullClean()', async () => {
    const c = await Counter.objects.create({ plain: 42 })
    expect((await Counter.objects.get({ pk: c.pk })).plain).toBe(42)
    await expect(Counter.objects.create({ plain: Number(BIG) })).rejects.toThrow(DataError)
    // A value written by something else: reading it in number mode raises instead of rounding.
    const conn = await connections.get()
    await conn.execute(`UPDATE numeric_counter SET plain = 9007199254740993 WHERE id = ${c.pk}`)
    await expect(Counter.objects.get({ pk: c.pk })).rejects.toThrow(/beyond Number.MAX_SAFE_INTEGER/)

    const fine = new Counter({ views: INT64_MAX, positive: BIG, label: '1' })
    await fine.fullClean()
    await expect(new Counter({ views: 1n, positive: -1n }).fullClean()).rejects.toThrow(ValidationError)
    await expect(new Counter({ views: 1n, plain: Number(BIG) }).fullClean()).rejects.toThrow(
      'Ensure this value is less than or equal to 9007199254740991.',
    )
  })

  it('drizzle queries convert 64-bit keys by mode, and refuse values the driver rounded', async () => {
    await Counter.objects.create({ id: 5n, views: 7n, label: '8' })
    const table = Counter.table(pg ? 'postgresql' : 'sqlite')
    const small = await (await getDrizzle()).select().from(table)
    expect([small[0].id, small[0].views, small[0].label]).toEqual([5n, 7n, '8'])
    await (await getDrizzle()).insert(table).values({ views: 1n })
    expect(await Counter.objects.count()).toBe(2)
    await Counter.objects.all().delete()

    const c = await Counter.objects.create({ id: BIG, views: INT64_MAX })
    await Hit.objects.create({ counter: c })
    const rows = async () => (await getDrizzle()).select().from(table)
    const keys = async () => (await getDrizzle()).select().from(Hit.table(pg ? 'postgresql' : 'sqlite'))
    if (pg) {
      expect((await rows())[0]).toMatchObject({ id: BIG, views: INT64_MAX })
      expect((await keys())[0].counterId).toBe(BIG)
    } else {
      // better-sqlite3 and D1 hand drizzle a rounded number: never pass it on as the value.
      await expect(rows()).rejects.toThrow(/rounded a 64-bit value.*CAST\(id AS TEXT\)/)
      await expect(keys()).rejects.toThrow(DataError)
    }
  })

  it('serializes big values to JSON and fixtures exactly', async () => {
    const c = await Counter.objects.create({ id: BIG, views: INT64_MAX, label: '7' })
    const json = JSON.parse(JSON.stringify(c))
    expect(json).toMatchObject({ id: '9007199254740993', views: '9223372036854775807', label: '7' })
    await Ledger.objects.create({ name: 'a', amount: '12.5' })
    const fixtures = await dumpData({ labels: ['numeric.Counter', 'numeric.Ledger'] })
    const counter = fixtures.find((f) => f.model === 'numeric.counter')!
    expect(counter.pk).toBe('9007199254740993')
    expect(counter.fields.views).toBe('9223372036854775807')
    await Counter.objects.all().delete()
    await Ledger.objects.all().delete()
    await loadData(fixtures)
    expect((await Counter.objects.get({ pk: BIG })).views).toBe(INT64_MAX)
    expect(Number((await Ledger.objects.get({ name: 'a' })).amount)).toBe(12.5)
  })
})

describe.each(testBackends())('review regressions (%s)', (backend) => {
  const pg = backend === 'pglite'
  let db: TestDatabase
  beforeAll(async () => {
    db = await setupTestDatabase({ using: backend, models: numericModels })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
  })
  beforeEach(async () => {
    await db.flush()
  })

  async function counters() {
    for (const v of [9n, 100n, 10n]) await Counter.objects.create({ views: v })
  }

  it('1: orders by a 64-bit annotation numerically, not as text', async () => {
    await counters()
    const byAnnotation = await Counter.objects
      .annotate({ v: F('views') })
      .orderBy('v')
      .fetch()
    expect(byAnnotation.map((c: any) => c.v)).toEqual([9n, 10n, 100n])
    expect(
      await Counter.objects
        .annotate({ v: F('views') })
        .orderBy('-v')
        .values('v')
        .fetch(),
    ).toEqual([{ v: 100n }, { v: 10n }, { v: 9n }])
    const grouped = await Counter.objects
      .values('id')
      .annotate({ m: Max('views') })
      .orderBy('m')
      .valuesList('m', { flat: true })
      .fetch()
    expect(grouped).toEqual([9n, 10n, 100n])
  })

  it('2: aggregates an annotation over a wrapped query as integers', async () => {
    await counters()
    await Counter.objects.create({ views: BIG })
    await Counter.objects.create({ views: 2n })
    const out = await Counter.objects
      .annotate({ v: F('views') })
      .distinct()
      .aggregate({ m: Max('v'), mn: Min('v'), s: Sum('v'), n: Count('v') })
    expect(out).toEqual({ m: BIG, mn: 2n, s: BIG + 121n, n: 5 })
  })

  it('4: saves, updates and filters decimals given as JS floats', async () => {
    const row = new Ledger({ name: 'f', amount: 1.1 * 1.1, price: 0.1 + 0.2 })
    await row.fullClean()
    await row.save()
    const back = await Ledger.objects.get({ pk: row.pk })
    expect(back.amount).toBe('1.21')
    expect(back.price).toBe('0.3000')
    expect(await Ledger.objects.filter({ pk: row.pk }).update({ amount: 1.1 * 1.1 * 1.1 })).toBe(1)
    expect((await Ledger.objects.get({ pk: row.pk })).amount).toBe('1.331')
    expect(await Ledger.objects.filter({ price: 0.1 + 0.2 }).count()).toBe(1)
  })

  it('5: dumps many-to-many keys to a bigint pk exactly', async () => {
    const c = await Counter.objects.create({ id: BIG })
    const board = await Board.objects.create({ name: 'b' })
    await board.counters.add(c)
    const fixtures = await dumpData({ labels: ['numeric.Board'] })
    expect(fixtures[0].fields.counters).toEqual(['9007199254740993'])
    await Board.objects.all().delete()
    await loadData(fixtures)
    expect((await (await Board.objects.get({ name: 'b' })).counters.all().fetch()).map((x) => x.pk)).toEqual([
      BIG,
    ])
  })

  it('6: integer × float is a float, integer × decimal a decimal (Django)', async () => {
    const c = await Counter.objects.create({ plain: 5, views: 4n })
    const row = await Counter.objects
      .annotate({ x: F('plain').mul(1.5), y: F('views').mul(1.5), z: F('views').add(F('plain')) })
      .get({ pk: c.pk })
    expect([(row as any).x, (row as any).y, (row as any).z]).toEqual([7.5, 6, 9n])
    await Ledger.objects.create({ name: 'd', amount: '2.5', price: '1' })
    const dec = await Ledger.objects.annotate({ t: F('price').mul(Value(3)) }).get({ name: 'd' })
    expect((dec as any).t).toBe('3.0000')
  })

  it('7, 12: decimal division stays decimal; huge literals are not clamped', async () => {
    await Ledger.objects.create({ name: 'a', amount: '13', price: '13' })
    await Ledger.objects.create({ name: 'b', amount: '13.50', price: '13.50' })
    const rows = await Ledger.objects
      .annotate({ x: F('price').div(3) })
      .orderBy('name')
      .fetch()
    expect(rows.map((r: any) => r.x)).toEqual(['4.3333', '4.5000'])
    const unb = await Ledger.objects.annotate({ x: F('amount').div(3) }).get({ name: 'a' })
    expect(Number((unb as any).x)).toBeCloseTo(13 / 3, 10)
    if (pg) return
    const big = await Counter.objects.create({ plain: 2 })
    const r = await Counter.objects.annotate({ x: F('plain').mul(1e20) }).get({ pk: big.pk })
    expect((r as any).x).toBe(2e20)
  })

  it('8, 9: lookups neither raise on long values nor round them', async () => {
    await Ledger.objects.create({ name: 'm', amount: '10', price: '10.00' })
    expect(await Ledger.objects.filter({ amount__lt: '9999999999999999.99' }).count()).toBe(1)
    expect(await Ledger.objects.filter({ price__lt: '999999999999999999.99' }).count()).toBe(1)
    expect(await Ledger.objects.filter({ price__gt: '9.995' }).count()).toBe(1)
    expect(await Ledger.objects.filter({ price__gt: '10.004' }).count()).toBe(0)
  })

  it('compares with a scalar subquery (exact / gt against valuesList flat)', async () => {
    await counters()
    const top = Counter.objects.orderBy('-views').valuesList('views', { flat: true }).slice(0, 1)
    expect(await Counter.objects.filter({ views: top }).valuesList('views', { flat: true }).fetch()).toEqual([
      100n,
    ])
    expect(await Counter.objects.filter({ views__lt: top }).count()).toBe(2)
  })

  it('refuses out-of-range bigint literals and saves instead of storing a float (re-check)', async () => {
    const c = await Counter.objects.create({ views: 5n })
    await expect(
      Counter.objects.filter({ pk: c.pk }).update({ views: F('views').add(2n ** 63n) }),
    ).rejects.toThrow(DataError)
    await expect(Counter.objects.filter({ pk: c.pk }).update({ views: 2n ** 63n })).rejects.toThrow(
      'out of range for a 64-bit integer',
    )
    await expect(Counter.objects.create({ views: -(2n ** 63n) - 1n })).rejects.toThrow(DataError)
    await expect(Counter.objects.annotate({ x: Value(2n ** 64n) }).fetch()).rejects.toThrow(DataError)
    await expect(Hit.objects.create({ counterId: 2n ** 63n })).rejects.toThrow(DataError)
    // The row is untouched and still readable.
    expect((await Counter.objects.get({ pk: c.pk })).views).toBe(5n)
    const conn = await connections.get()
    const [row] = (
      await conn.execute(`SELECT CAST(views AS TEXT) AS v FROM numeric_counter WHERE id = ${c.pk}`)
    ).rows
    expect(row.v).toBe('5')
  })

  it('compares out-of-range integer lookups instead of raising (Django 5 overflow lookups)', async () => {
    await counters()
    await Counter.objects.create({ views: 1n, plain: 7 })
    expect(await Counter.objects.filter({ views__lt: 1e20 }).count()).toBe(4)
    expect(await Counter.objects.filter({ views__gt: 1e20 }).count()).toBe(0)
    expect(await Counter.objects.filter({ views: 2n ** 64n }).count()).toBe(0)
    expect(await Counter.objects.filter({ views__gte: -(2n ** 70n) }).count()).toBe(4)
    expect(await Counter.objects.filter({ views__in: [9n, 2n ** 64n] }).count()).toBe(1)
    expect(await Counter.objects.filter({ views__in: [2n ** 64n] }).count()).toBe(0)
    // Number mode: an unsafe or out-of-range lookup value compares, only saving refuses it.
    expect(await Counter.objects.filter({ plain__lt: 1e20 }).count()).toBe(1)
    expect(await Counter.objects.filter({ plain: 9007199254740993n }).count()).toBe(0)
    const c = await Counter.objects.first()
    await Hit.objects.create({ counter: c!, n: 3 })
    // A 32-bit column on Postgres: 3e9 is out of its range there, in range on SQLite/D1; same answer.
    expect(await Hit.objects.filter({ n__lt: 3e9 }).count()).toBe(1)
    expect(await Hit.objects.filter({ n: 3e9 }).count()).toBe(0)
  })

  it('divides decimals by integer columns without truncating on SQLite/D1 (re-check)', async () => {
    await Ledger.objects.create({ name: 'a', amount: '13', price: '13', qty: 3 })
    await Ledger.objects.create({ name: 'b', amount: '13.50', price: '13.50', qty: 3 })
    const rows = await Ledger.objects
      .annotate({ x: F('price').div(F('qty')) })
      .orderBy('name')
      .fetch()
    expect(rows.map((r: any) => r.x)).toEqual(['4.3333', '4.5000'])
    const unb = await Ledger.objects.annotate({ x: F('amount').div(F('qty')) }).get({ name: 'a' })
    expect(Number((unb as any).x)).toBeCloseTo(13 / 3, 10)
  })

  it('filters on decimal arithmetic annotations (expressions have no SQLite affinity; re-check 2)', async () => {
    await Ledger.objects.create({ name: 'a', amount: '13', price: '13', qty: 3 })
    await Ledger.objects.create({ name: 'b', amount: '13.50', price: '13.50', qty: 3 })
    const div = Ledger.objects.annotate({ x: F('price').div(F('qty')) })
    expect(await div.filter({ x__gt: '4.3' }).count()).toBe(2)
    expect(await div.filter({ x__gt: 4.4 }).count()).toBe(1)
    expect(await div.filter({ x__lt: '4.4' }).count()).toBe(1)
    expect(await div.filter({ x__range: ['4.4', 4.6] }).count()).toBe(1)
    expect(await div.filter({ x: '4.5' }).count()).toBe(1)
    expect(await div.filter({ x__in: [4.5, '9'] }).count()).toBe(1)
    const add = Ledger.objects.annotate({ x: F('price').add(1) })
    expect(await add.filter({ x__gt: '14.1' }).count()).toBe(1)
    expect(await add.filter({ x: 14 }).count()).toBe(1)
    // Integer on the left: the result is a decimal (Django), compared as a number.
    const mul = Ledger.objects.annotate({ x: F('qty').mul(F('price')) })
    expect(await mul.filter({ x__gt: '39.5' }).count()).toBe(1)
    expect(await mul.filter({ x: '39' }).count()).toBe(1)
    expect(await mul.filter({ x__gte: 39 }).count()).toBe(2)
    const unbounded = Ledger.objects.annotate({ x: F('amount').div(F('qty')) })
    expect(await unbounded.filter({ x__gt: '4.4', x__lte: '4.5' }).count()).toBe(1)
    // An aggregate in HAVING, and a plain column annotation, still compare.
    const grouped = await Ledger.objects
      .values('qty')
      .annotate({ s: Sum('price') })
      .filter({ s__gt: '26' })
      .valuesList('qty', { flat: true })
      .fetch()
    expect(grouped).toEqual([3])
    expect(
      await Ledger.objects
        .annotate({ x: F('price') })
        .filter({ x__gt: '13.25' })
        .count(),
    ).toBe(1)
  })

  it('filters 64-bit arithmetic annotations by values beyond 2^53 (re-check 3)', async () => {
    const MAX = 2n ** 63n - 1n
    const MIN = -(2n ** 63n)
    await Counter.objects.create({ views: MAX })
    await Counter.objects.create({ views: 9n })
    const minRow = await Counter.objects.create({ views: MIN })
    const sub = Counter.objects.exclude({ pk: minRow.pk }).annotate({ x: F('views').sub(1) })
    expect(await sub.filter({ x: MAX - 1n }).count()).toBe(1)
    expect(await sub.filter({ x: String(MAX - 1n) }).count()).toBe(1)
    expect(await sub.filter({ x__gt: MAX - 2n }).count()).toBe(1)
    expect(await sub.filter({ x__gte: String(MAX - 1n) }).count()).toBe(1)
    expect(await sub.filter({ x__lt: BIG }).count()).toBe(1)
    expect(await sub.filter({ x__lte: 8n }).count()).toBe(1)
    expect(await sub.filter({ x__in: [MAX - 1n, '8'] }).count()).toBe(2)
    expect(await sub.filter({ x__range: [BIG, MAX] }).count()).toBe(1)
    expect(await sub.filter({ x__gt: 9007199254740991 }).count()).toBe(1)
    expect(await sub.filter({ x: 8 }).count()).toBe(1)
    // A fractional bound isn't truncated to an integer.
    expect(await sub.filter({ x__gt: 7.5 }).count()).toBe(2)
    expect(await sub.filter({ x__lt: 8.5 }).count()).toBe(1)
    expect(await sub.filter({ x__gte: 7.5 }).count()).toBe(2)
    expect(await sub.filter({ x__lte: 8.5 }).count()).toBe(1)
    expect(await sub.filter({ x: 8.5 }).count()).toBe(0)
    expect(await sub.filter({ x__in: [8, 8.5] }).count()).toBe(1)
    expect(await sub.filter({ x__range: [7.5, 8.5] }).count()).toBe(1)
    // Fractional bounds on a plain integer column, too (Postgres refused them before).
    expect(await Counter.objects.filter({ views__gt: 8.5, views__lt: 9.5 }).count()).toBe(1)
    // (−2^63 − 10 would overflow: Postgres refuses it, so that row is left out here.)
    const add = Counter.objects.exclude({ pk: minRow.pk }).annotate({ x: F('views').sub(10).add(5) })
    expect(await add.filter({ x: MAX - 5n }).count()).toBe(1)
    expect(await add.filter({ x__gt: String(BIG) }).count()).toBe(1)
    const mul = Counter.objects.annotate({ x: F('views').mul(1) })
    expect(await mul.filter({ x: MAX }).count()).toBe(1)
    expect(await mul.filter({ x: MIN }).count()).toBe(1)
    expect(await mul.filter({ x__lt: String(-BIG) }).count()).toBe(1)
    expect(await mul.filter({ x__in: [MIN, MAX] }).count()).toBe(2)
  })

  it('validates decimal places like Django: trailing zeros count', async () => {
    const field = Ledger._meta.getForwardField('price') as DecimalField<any>
    expect(() => field.clean('1.50000', new Ledger())).toThrow(
      'Ensure that there are no more than 4 decimal places.',
    )
    expect(field.clean('1.5000', new Ledger())).toBe('1.5000')
    expect(() => new DecimalField({ maxDigits: 3, decimalPlaces: 1 }).clean('1.23', new Ledger())).toThrow(
      'Ensure that there are no more than 1 decimal place.',
    )
  })
})

describe.skipIf(!pgUrl)('unbounded decimals and 64-bit integers (real Postgres)', () => {
  usePostgres(numericModels)
  beforeEach(async () => {
    await Hit.objects.all().delete()
    await Counter.objects.all().delete()
    await Ledger.objects.all().delete()
  })

  it('keeps numeric exact through postgres.js, in sums and averages too', async () => {
    await Ledger.objects.create({ name: 'a', amount: HUGE })
    await Ledger.objects.create({ name: 'b', amount: '0.000000000000000000000001' })
    expect((await Ledger.objects.get({ name: 'a' })).amount).toBe(HUGE)
    const { sum, avg } = await Ledger.objects.aggregate({ sum: Sum('amount'), avg: Avg('amount') })
    expect(sum).toBe('123456789012345678901234.123456789000000000000001')
    expect(avg!.startsWith('61728394506172839450617.0617283945')).toBe(true)
    expect(await Ledger.objects.filter({ amount__gt: '123456789012345678901234.123456788' }).count()).toBe(1)
  })

  it('reads int8 beyond 2^53 exactly (postgres.js gives the digit string) and refuses it in number mode', async () => {
    const c = await Counter.objects.create({ id: BIG, views: INT64_MAX, label: String(INT64_MIN) })
    const got = await Counter.objects.get({ pk: BIG })
    expect([got.id, got.views, got.label]).toEqual([BIG, INT64_MAX, String(INT64_MIN)])
    expect(await Counter.objects.aggregate({ max: Max('views'), sum: Sum('views') })).toEqual({
      max: INT64_MAX,
      sum: INT64_MAX,
    })
    await (await connections.get()).execute(`UPDATE numeric_counter SET plain = ${BIG} WHERE id = ${c.pk}`)
    await expect(Counter.objects.get({ pk: BIG })).rejects.toThrow(DataError)
    const hits = await Promise.all(
      Array.from({ length: 10 }, () =>
        Counter.objects.filter({ pk: BIG }).update({ views: F('views').sub(1) }),
      ),
    )
    expect(hits.reduce((a, b) => a + b, 0)).toBe(10)
    expect((await Counter.objects.values('views').get({ pk: BIG })).views).toBe(INT64_MAX - 10n)
  })
})
