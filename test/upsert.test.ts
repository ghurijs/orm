// `upsert()` and `bulkCreate({ updateConflicts })`: INSERT … ON CONFLICT (…) DO UPDATE SET … [WHERE …] RETURNING …
// in one statement, on SQLite, PGlite and D1 (and a real Postgres server when TEST_DATABASE_URL is set, for real
// concurrency: SQLite, PGlite and D1 have one connection, so statements never overlap there).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { captureQueries, Excluded, F, FieldDoesNotExist, FieldError, Now, Q, Value } from '../src/index'
import { setupTestDatabase, type TestDatabase, testBackends } from '../src/testing'
import { pgUrl, usePostgres } from './postgres-helpers'
import { Shop, StoreOrder, Usage, upsertModels } from './upsert-models'

const MONTH = 202612

/** The billing counter of the improvement map: add the event's units, remember the event, skip a replay. */
function bump(shop: Shop, eventId: string, units = 1) {
  return Usage.objects.upsert(
    { shop, monthYyyymm: MONTH, totalUsed: units, lastEventId: eventId },
    {
      conflict: ['shop', 'monthYyyymm'],
      update: {
        totalUsed: F('totalUsed').add(Excluded('totalUsed')),
        lastEventId: Excluded('lastEventId'),
        updatedAt: Now(),
      },
      where: Q.not({ lastEventId: Excluded('lastEventId') }),
      returning: ['totalUsed', 'overageCount'],
    },
  )
}

const inserts = (queries: Array<{ sql: string }>) =>
  queries.map((q) => q.sql).filter((s) => /^INSERT /i.test(s))

describe.each(testBackends())('upsert() (%s)', (backend) => {
  let db: TestDatabase
  beforeAll(async () => {
    db = await setupTestDatabase({ using: backend, models: upsertModels })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
  })
  beforeEach(async () => {
    await db.flush()
  })

  it('inserts, then updates the conflicting row with expressions, in one statement each', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    const [first, queries] = await captureQueries(() => bump(shop, 'e1'))
    expect(first).toEqual({ totalUsed: 1, overageCount: 0 })
    expect(queries).toHaveLength(1)
    const [sql] = inserts(queries)
    expect(sql).toContain('ON CONFLICT ("shop_id", "month_yyyymm") DO UPDATE SET "total_used" = ')
    expect(sql).toContain('("upsert_usage"."total_used" + EXCLUDED."total_used")')
    expect(sql).toMatch(/ WHERE NOT COALESCE\(.*\) RETURNING "total_used", "overage_count"$/)

    expect(await bump(shop, 'e2', 5)).toEqual({ totalUsed: 6, overageCount: 0 })
    const row = await Usage.objects.get({ shop })
    expect(row.totalUsed).toBe(6)
    expect(row.lastEventId).toBe('e2')
    expect(await Usage.objects.count()).toBe(1)
  })

  it('skips the update when `where` is false: a replayed event is a no-op and returns null', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    expect(await bump(shop, 'e1')).toEqual({ totalUsed: 1, overageCount: 0 })
    expect(await bump(shop, 'e1')).toBeNull()
    expect(await bump(shop, 'e1')).toBeNull()
    expect(await bump(shop, 'e2')).toEqual({ totalUsed: 2, overageCount: 0 })
    expect((await Usage.objects.get({ shop })).totalUsed).toBe(2)
  })

  it('adds up 40 concurrent increments exactly', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => bump(shop, `e${i}`)))
    expect((await Usage.objects.get({ shop })).totalUsed).toBe(40)
    // Each statement saw its own new total: 1..40, once each.
    const totals = results.map((r) => r?.totalUsed).sort((a, b) => a - b)
    expect(totals).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
  })

  it('returns the stored row as an instance when `returning` is omitted', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    const opts = {
      conflict: ['shop', 'monthYyyymm'],
      update: { totalUsed: F('totalUsed').add(1), overageCount: F('overageCount').add(Value(2)) },
    }
    const created = await Usage.objects.upsert({ shop, monthYyyymm: MONTH, totalUsed: 10 }, opts)
    expect(created).toBeInstanceOf(Usage)
    expect(created!.pk).toEqual(expect.any(Number))
    expect(created!._state.adding).toBe(false)
    expect(created!.totalUsed).toBe(10)
    const updated = await Usage.objects.upsert({ shop, monthYyyymm: MONTH, totalUsed: 10 }, opts)
    expect(updated!.pk).toBe(created!.pk)
    expect(updated!.totalUsed).toBe(11)
    expect(updated!.overageCount).toBe(2)
    expect(updated!.updatedAt).toBeInstanceOf(Date)
    // A passed instance is refreshed in place.
    const obj = new Usage({ shop, monthYyyymm: MONTH, totalUsed: 1 })
    expect(await Usage.objects.upsert(obj, opts)).toBe(obj)
    expect(obj.pk).toBe(created!.pk)
    expect(obj.totalUsed).toBe(12)
  })

  it('accepts field names for `update` (each set to its incoming value), and a `where` on the existing row', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    const put = (total: number) =>
      Usage.objects.upsert(
        { shop, monthYyyymm: MONTH, totalUsed: total, overageCount: total * 2 },
        {
          conflict: ['shop', 'monthYyyymm'],
          update: ['totalUsed', 'overageCount'],
          where: { totalUsed__lt: 5 },
        },
      )
    expect((await put(3))!.totalUsed).toBe(3)
    expect((await put(7))!.overageCount).toBe(14)
    // The stored total (7) is no longer below 5: left alone.
    expect(await put(1)).toBeNull()
    expect((await Usage.objects.get({ shop })).totalUsed).toBe(7)
  })

  it("conflicts on 'pk' for a composite primary key", async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    const write = (total: string) =>
      StoreOrder.objects.upsert(
        { shop, orderId: 9_007_199_254, total },
        { conflict: 'pk', update: { total: Excluded('total'), events: F('events').add(1) } },
      )
    const [first, queries] = await captureQueries(() => write('10.00'))
    expect(inserts(queries)[0]).toContain('ON CONFLICT ("shop_id", "order_id") DO UPDATE SET')
    expect(first!.pk).toEqual([shop.pk, 9_007_199_254])
    expect(first!.events).toBe(1)
    const second = await write('12.50')
    expect(second!.pk).toEqual([shop.pk, 9_007_199_254])
    expect(second!.events).toBe(2)
    expect(second!.total).toBe('12.50')
    expect(
      await StoreOrder.objects.upsert(
        { shop, orderId: 9_007_199_254, total: '1.00' },
        { conflict: ['pk'], update: ['total'], returning: ['pk', 'events'] },
      ),
    ).toEqual({ pk: [shop.pk, 9_007_199_254], events: 2 })
    expect(await StoreOrder.objects.count()).toBe(1)
  })

  it('checks its options like Django', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    const row = { shop, monthYyyymm: MONTH }
    const conflict = ['shop', 'monthYyyymm']
    await expect(Usage.objects.upsert(row, { conflict, update: [] })).rejects.toThrow(
      'Fields that will be updated when a row insertion fails on conflicts must be provided.',
    )
    await expect(Usage.objects.upsert(row, { conflict: [], update: ['totalUsed'] })).rejects.toThrow(
      'Unique fields that can trigger the upsert must be provided.',
    )
    await expect(Usage.objects.upsert(row, { conflict, update: ['id'] })).rejects.toThrow(
      'upsert() cannot be used with primary keys in update.',
    )
    await expect(Usage.objects.upsert(row, { conflict, update: ['nope'] })).rejects.toThrow(FieldDoesNotExist)
    await expect(
      StoreOrder.objects.upsert({ shop, orderId: 1, total: '1' }, { conflict: 'pk', update: ['orderId'] }),
    ).rejects.toThrow('upsert() cannot be used with primary keys in update.')
    await expect(
      Usage.objects.upsert(row, { conflict, update: { totalUsed: Excluded('shop__domain') } }),
    ).rejects.toThrow("Cannot resolve Excluded('shop__domain')")
    // EXCLUDED only exists in ON CONFLICT DO UPDATE.
    await expect(Usage.objects.filter({ totalUsed: Excluded('totalUsed') }).count()).rejects.toThrow(
      FieldError,
    )
    // No unique constraint on the target: the database refuses it.
    await expect(
      Usage.objects.upsert(row, { conflict: ['monthYyyymm'], update: ['totalUsed'] }),
    ).rejects.toThrow()
  })
})

describe.each(testBackends())('bulkCreate({ updateConflicts }) (%s)', (backend) => {
  let db: TestDatabase
  beforeAll(async () => {
    db = await setupTestDatabase({ using: backend, models: upsertModels })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
  })
  beforeEach(async () => {
    await db.flush()
  })

  it('updates updateFields with the incoming values on a uniqueFields conflict (Django 4.1)', async () => {
    const a = await Shop.objects.create({ domain: 'a.example' })
    const b = await Shop.objects.create({ domain: 'b.example' })
    const existing = await Usage.objects.create({
      shop: a,
      monthYyyymm: MONTH,
      totalUsed: 5,
      overageCount: 1,
    })
    const objs = [
      new Usage({ shop: a, monthYyyymm: MONTH, totalUsed: 7, overageCount: 9 }),
      new Usage({ shop: b, monthYyyymm: MONTH, totalUsed: 3 }),
    ]
    const [out, queries] = await captureQueries(() =>
      Usage.objects.bulkCreate(objs, {
        updateConflicts: true,
        uniqueFields: ['shop', 'monthYyyymm'],
        updateFields: ['totalUsed'],
      }),
    )
    expect(out).toBe(objs)
    expect(inserts(queries)).toHaveLength(1)
    // Primary keys are read back for inserted and updated rows alike (Django 5.0).
    expect(objs[0].pk).toBe(existing.pk)
    expect(objs[1].pk).toEqual(expect.any(Number))
    expect(objs.every((o) => !o._state.adding)).toBe(true)
    const stored = await Usage.objects.get({ pk: existing.pk })
    expect(stored.totalUsed).toBe(7)
    expect(stored.overageCount).toBe(1) // not in updateFields
    expect(await Usage.objects.count()).toBe(2)
    // An instance that already had a key gets the stored row's key when its row became an update.
    const withKey = new Usage({ id: 999_999, shop: b, monthYyyymm: MONTH, totalUsed: 4 })
    await Usage.objects.bulkCreate([withKey], {
      updateConflicts: true,
      uniqueFields: ['shop', 'monthYyyymm'],
      updateFields: ['totalUsed'],
    })
    expect(withKey.pk).toBe(objs[1].pk)
    expect(await Usage.objects.count()).toBe(2)
  })

  it('takes expressions in updateFields (beyond Django)', async () => {
    const a = await Shop.objects.create({ domain: 'a.example' })
    await Usage.objects.create({ shop: a, monthYyyymm: MONTH, totalUsed: 5 })
    await Usage.objects.bulkCreate(
      [
        new Usage({ shop: a, monthYyyymm: MONTH, totalUsed: 2 }),
        new Usage({ shop: a, monthYyyymm: 202701, totalUsed: 4 }),
      ],
      {
        updateConflicts: true,
        uniqueFields: ['shop', 'monthYyyymm'],
        updateFields: { totalUsed: F('totalUsed').add(Excluded('totalUsed')) },
      },
    )
    expect(
      await Usage.objects.orderBy('monthYyyymm').valuesList('totalUsed', { flat: true }).fetch(),
    ).toEqual([7, 4])
  })

  it("works on a composite primary key with uniqueFields: ['pk']", async () => {
    const a = await Shop.objects.create({ domain: 'a.example' })
    await StoreOrder.objects.create({ shop: a, orderId: 1, total: '1.00' })
    await StoreOrder.objects.bulkCreate(
      [
        new StoreOrder({ shop: a, orderId: 1, total: '2.00' }),
        new StoreOrder({ shop: a, orderId: 2, total: '3.00' }),
      ],
      {
        updateConflicts: true,
        uniqueFields: ['pk'],
        updateFields: { total: Excluded('total'), events: F('events').add(1) },
      },
    )
    const rows = await StoreOrder.objects.orderBy('orderId').values('orderId', 'total', 'events').fetch()
    expect(rows).toEqual([
      { orderId: 1, total: '2.00', events: 2 },
      { orderId: 2, total: '3.00', events: 1 },
    ])
  })

  it('splits a large upsert under the parameter limit, counting the DO UPDATE parameters', async () => {
    const shops = await Shop.objects.bulkCreate(
      Array.from({ length: 30 }, (_, i) => new Shop({ domain: `s${i}.example` })),
    )
    const rows = () =>
      shops.flatMap((shop) =>
        Array.from({ length: 5 }, (_, m) => new Usage({ shop, monthYyyymm: 202601 + m, totalUsed: 1 })),
      )
    const opts = {
      updateConflicts: true,
      uniqueFields: ['shop', 'monthYyyymm'],
      updateFields: { totalUsed: F('totalUsed').add(Value(10)), lastEventId: Value('replayed') },
    }
    await Usage.objects.bulkCreate(rows(), opts)
    await Usage.objects.bulkCreate(rows(), opts)
    expect(await Usage.objects.count()).toBe(150)
    expect(await Usage.objects.filter({ totalUsed: 11, lastEventId: 'replayed' }).count()).toBe(150)
  })

  it('checks its options like Django', async () => {
    const a = await Shop.objects.create({ domain: 'a.example' })
    const objs = () => [new Usage({ shop: a, monthYyyymm: MONTH })]
    await expect(
      Usage.objects.bulkCreate(objs(), { ignoreConflicts: true, updateConflicts: true }),
    ).rejects.toThrow('ignoreConflicts and updateConflicts are mutually exclusive.')
    await expect(
      Usage.objects.bulkCreate(objs(), { updateConflicts: true, uniqueFields: ['shop', 'monthYyyymm'] }),
    ).rejects.toThrow('Fields that will be updated when a row insertion fails on conflicts must be provided.')
    await expect(
      Usage.objects.bulkCreate(objs(), { updateConflicts: true, updateFields: ['totalUsed'] }),
    ).rejects.toThrow('Unique fields that can trigger the upsert must be provided.')
    await expect(
      Usage.objects.bulkCreate(objs(), {
        updateConflicts: true,
        uniqueFields: ['shop', 'monthYyyymm'],
        updateFields: ['pk'],
      }),
    ).rejects.toThrow('bulkCreate() cannot be used with primary keys in updateFields.')
    expect(await Usage.objects.count()).toBe(0)
  })
})

describe.skipIf(!pgUrl)('upsert() between concurrent Postgres connections', () => {
  usePostgres(upsertModels)

  beforeEach(async () => {
    await Usage.objects.all().delete()
    await StoreOrder.objects.all().delete()
    await Shop.objects.all().delete()
  })

  it('adds up 40 concurrent increments exactly, and returns each new total once', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => bump(shop, `e${i}`)))
    expect((await Usage.objects.get({ shop })).totalUsed).toBe(40)
    const totals = results.map((r) => r?.totalUsed).sort((a, b) => a - b)
    expect(totals).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
  })

  it('applies a replayed event once when the copies race', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    await bump(shop, 'e0')
    const results = await Promise.all(Array.from({ length: 40 }, () => bump(shop, 'dup')))
    expect(results.filter((r) => r !== null)).toEqual([{ totalUsed: 2, overageCount: 0 }])
    expect((await Usage.objects.get({ shop })).totalUsed).toBe(2)
  })

  it('upserts a composite key concurrently', async () => {
    const shop = await Shop.objects.create({ domain: 'a.example' })
    await Promise.all(
      Array.from({ length: 20 }, () =>
        StoreOrder.objects.upsert(
          { shop, orderId: 7, total: '1.00' },
          { conflict: 'pk', update: { events: F('events').add(1) } },
        ),
      ),
    )
    expect((await StoreOrder.objects.get({ pk: [shop.pk, 7] })).events).toBe(20)
  })
})
