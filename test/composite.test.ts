import { ImproperlyConfigured, ValidationError } from '@ghuri/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { checkCompositePrimaryKeys } from '../src/checks'
import {
  CASCADE,
  CharField,
  CompositePrimaryKey,
  Count,
  captureQueries,
  createModelClass,
  FieldError,
  ForeignKey,
  IntegerField,
  IntegrityError,
  ManyToManyField,
  Max,
  Model,
  ModelRegistry,
  OneToOneField,
  preDelete,
  Sum,
} from '../src/index'
import {
  dumpData,
  fieldFromSpec,
  loadData,
  PostgresSchemaEditor,
  SqliteSchemaEditor,
} from '../src/migrations'
import { setupTestDatabase, type TestDatabase, testBackends } from '../src/testing'
import { Coupon, compositeModels, Order, OrderLineItem, Product, Release } from './composite-models'

function isolated(
  name: string,
  fields: Record<string, any>,
  app = 'iso',
  registry = new ModelRegistry({ isolated: true }),
) {
  const cls = createModelClass(name, fields, { meta: { appLabel: app }, registry })
  void cls._meta
  return cls
}

describe('CompositePrimaryKey definition', () => {
  it('is the virtual pk; its members keep primaryKey false', () => {
    const meta = OrderLineItem._meta
    expect(meta.pk).toBeInstanceOf(CompositePrimaryKey)
    expect(meta.pk.name).toBe('pk')
    expect(meta.isCompositePk).toBe(true)
    expect(meta.pkFields.map((f) => f.name)).toEqual(['product', 'order'])
    expect(meta.pkFields.every((f) => !f.primaryKey)).toBe(true)
    expect(meta.findField('id')).toBeUndefined()
    expect(meta.concreteFields.map((f) => f.name)).toEqual(['product', 'order', 'quantity', 'coupon'])
    expect(meta.fields.map((f) => f.name)).toContain('pk')
    expect((meta.pk as CompositePrimaryKey).columns).toEqual(['product_id', 'order_id'])
    expect(meta.pk.editable).toBe(false)
    expect(meta.pk.concrete).toBe(false)
    expect(Product._meta.isCompositePk).toBe(false)
    expect(Product._meta.pkFields).toEqual([Product._meta.pk])
  })

  it('validates its arguments like Django', () => {
    expect(() => new CompositePrimaryKey('a')).toThrow(
      'CompositePrimaryKey must include at least two fields.',
    )
    expect(() => new CompositePrimaryKey()).toThrow('CompositePrimaryKey args must be unique strings.')
    expect(() => new CompositePrimaryKey('a', 'a')).toThrow(
      'CompositePrimaryKey args must be unique strings.',
    )
    expect(() => new CompositePrimaryKey('a', 'b', { default: 1 } as any)).toThrow('cannot have a default')
    expect(() => new CompositePrimaryKey('a', 'b', { dbDefault: 1 } as any)).toThrow('database default')
    expect(() => new CompositePrimaryKey('a', 'b', { dbColumn: 'x' } as any)).toThrow('dbColumn')
    expect(() => new CompositePrimaryKey('a', 'b', { editable: true } as any)).toThrow('cannot be editable')
    expect(() => new CompositePrimaryKey('a', 'b', { primaryKey: false } as any)).toThrow(
      'must be a primary key',
    )
    expect(() => new CompositePrimaryKey('a', 'b', { blank: false } as any)).toThrow('must be blank')
  })

  it("must be named 'pk', and 'pk' stays reserved for other fields", () => {
    const Bad = class extends Model({
      key: new CompositePrimaryKey('a', 'b'),
      a: new IntegerField(),
      b: new IntegerField(),
    }) {}
    expect(() => Bad._meta).toThrow(
      new ImproperlyConfigured("'CompositePrimaryKey' must be named 'pk' (Bad.key)."),
    )
    const Reserved = class extends Model({ pk: new IntegerField() }) {}
    expect(() => Reserved._meta).toThrow("'pk' is a reserved word")
  })

  it('instance.pk is a tuple: read, assigned and passed to the constructor', () => {
    const item = new OrderLineItem({ pk: [2, 3], quantity: 4 })
    expect(item.productId).toBe(2)
    expect(item.orderId).toBe(3)
    expect(item.pk).toEqual([2, 3])
    item.pk = [5, 6]
    expect([item.productId, item.orderId]).toEqual([5, 6])
    expect(() => {
      item.pk = 7
    }).toThrow("'pk' must be a list or a tuple.")
    expect(() => {
      item.pk = [1, 2, 3]
    }).toThrow("'pk' must have 2 elements.")
    item.pk = null
    expect(item.pk).toEqual([null, null])
    expect(new OrderLineItem({ product: 1, order: 2 }).pk).toEqual([1, 2])
    expect(String(new Release({ version: 1, name: 'a', date: '2024-01-01' }))).toBe(
      'Release object ((1, a, 2024-01-01))',
    )
    expect(new OrderLineItem({ pk: [1, 2] }).isEqual(new OrderLineItem({ pk: [1, 2] }))).toBe(true)
    expect(new OrderLineItem({ pk: [1, 2] }).isEqual(new OrderLineItem({ pk: [1, 3] }))).toBe(false)
  })

  it('deconstructs and rebuilds from a migration spec', () => {
    const spec = OrderLineItem._meta.pk.deconstruct()
    expect(spec).toEqual({ type: 'CompositePrimaryKey', options: { fieldNames: ['productId', 'orderId'] } })
    const rebuilt = fieldFromSpec({ type: 'CompositePrimaryKey', fieldNames: ['a', 'b'] })
    expect(rebuilt).toBeInstanceOf(CompositePrimaryKey)
    expect((rebuilt as CompositePrimaryKey).fieldNames).toEqual(['a', 'b'])
    expect(OrderLineItem._meta.pk.toPython('[1, 2]')).toEqual([1, 2])
  })

  it('creates PRIMARY KEY (a, b) tables on SQLite / D1 and PostgreSQL', () => {
    const sqlite = new SqliteSchemaEditor(null, { collectOnly: true }).tableSql(Release)
    expect(sqlite).toContain('PRIMARY KEY ("version", "name", "date")')
    expect(sqlite).not.toContain('"version" integer NOT NULL PRIMARY KEY')
    const pg = new PostgresSchemaEditor(null, { collectOnly: true }).tableSql(OrderLineItem)
    expect(pg).toContain('PRIMARY KEY ("product_id", "order_id")')
    expect(pg).not.toMatch(/"id"/)
  })

  it('builds a drizzle table with a composite primary key', () => {
    expect(() => Release.table('sqlite')).not.toThrow()
    expect(() => Release.table('postgresql')).not.toThrow()
  })

  it('system checks: members must be local, concrete, non-null fields listed once (models.E042)', () => {
    const reg = new ModelRegistry({ isolated: true })
    const Bad = isolated(
      'Bad',
      {
        pk: new CompositePrimaryKey('a', 'b', 'missing', 'aId'),
        a: new IntegerField(),
        b: new IntegerField({ null: true }),
      },
      'iso',
      reg,
    )
    const msgs = checkCompositePrimaryKeys([Bad])
    expect(msgs.map((m) => [m.id, m.msg, m.hint])).toEqual([
      [
        'models.E042',
        "'b' cannot be included in the composite primary key.",
        "'b' field may not set 'null: true'.",
      ],
      [
        'models.E042',
        "'missing' cannot be included in the composite primary key.",
        "'missing' is not a valid field.",
      ],
      [
        'models.E042',
        "'aId' cannot be included in the composite primary key.",
        "'aId' is not a valid field.",
      ],
    ])
    const Dup = isolated(
      'Dup',
      {
        pk: new CompositePrimaryKey('owner', 'ownerId'),
        owner: new ForeignKey('iso.Bad', { onDelete: CASCADE }),
      },
      'iso',
      reg,
    )
    const dup = checkCompositePrimaryKeys([Dup]).filter((m) => m.id === 'models.E042')
    expect(dup.map((m) => [m.msg, m.hint])).toEqual([
      [
        "'ownerId' cannot be included in the composite primary key.",
        "'ownerId' and 'owner' are the same fields.",
      ],
    ])
    expect(checkCompositePrimaryKeys(compositeModels)).toEqual([])
  })

  it('system checks: relations to a composite primary key are errors (fields.E347)', () => {
    const reg = new ModelRegistry({ isolated: true })
    const Target = isolated(
      'Target',
      {
        pk: new CompositePrimaryKey('a', 'b'),
        a: new IntegerField(),
        b: new IntegerField(),
        code: new CharField({ maxLength: 5, unique: true }),
      },
      'rel',
      reg,
    )
    const Src = isolated(
      'Src',
      {
        target: new ForeignKey('rel.Target', { onDelete: CASCADE }),
        one: new OneToOneField('rel.Target', { onDelete: CASCADE, relatedName: 'oneSrc' }),
        many: new ManyToManyField('rel.Target', { relatedName: 'manySrc' }),
        byCode: new ForeignKey('rel.Target', { onDelete: CASCADE, toField: 'code', relatedName: 'byCode' }),
      },
      'rel',
      reg,
    )
    const msgs = checkCompositePrimaryKeys([Target, Src])
    expect(msgs.map((m) => [m.id, String(m.obj)])).toEqual([
      ['fields.E347', 'Src.target'],
      ['fields.E347', 'Src.one'],
      ['fields.E347', 'Src.many'],
    ])
    expect(msgs[0].msg).toBe(
      "Field defines a relation to the CompositePrimaryKey of model 'Target' which is not supported.",
    )
    // Using such a relation fails clearly instead of misbehaving.
    expect(() => (Src._meta.getForwardField('target') as ForeignKey).targetField).toThrow(FieldError)
    expect(() => (Src._meta.getForwardField('target') as ForeignKey).targetField).toThrow(
      'which is not supported',
    )
  })
})

describe.each(testBackends())('composite primary keys (%s)', (backend) => {
  let db: TestDatabase
  beforeAll(async () => {
    db = await setupTestDatabase({ using: backend, models: compositeModels })
  }, 30_000)
  afterAll(async () => {
    await db?.teardown()
  })
  beforeEach(async () => {
    await db.flush()
  })

  async function fixture() {
    const apple = await Product.objects.create({ name: 'Apple' })
    const pear = await Product.objects.create({ name: 'Pear' })
    const o1 = await Order.objects.create({ reference: 'A755H' })
    const o2 = await Order.objects.create({ reference: 'B142C' })
    const i1 = await OrderLineItem.objects.create({ product: apple, order: o1, quantity: 1 })
    const i2 = await OrderLineItem.objects.create({ product: pear, order: o1, quantity: 2 })
    const i3 = await OrderLineItem.objects.create({ product: apple, order: o2, quantity: 3 })
    return { apple, pear, o1, o2, i1, i2, i3 }
  }

  it('creates the table with a composite primary key', async () => {
    const { apple, o1 } = await fixture()
    await expect(OrderLineItem.objects.create({ product: apple, order: o1, quantity: 9 })).rejects.toThrow(
      IntegrityError,
    )
    const r = await Release.objects.create({ version: 1, name: 'alpha', date: '2024-01-01' })
    expect(r.pk).toEqual([1, 'alpha', '2024-01-01'])
    await Release.objects.create({ version: 1, name: 'alpha', date: '2024-02-01' })
    expect(await Release.objects.count()).toBe(2)
  })

  it('get() / filter() by pk tuple, and every pk column in WHERE', async () => {
    const { apple, o1, o2 } = await fixture()
    const item = await OrderLineItem.objects.get({ pk: [apple.id, o2.id] })
    expect(item.quantity).toBe(3)
    expect(item.pk).toEqual([apple.id, o2.id])
    expect(await OrderLineItem.objects.filter({ pk: [apple.id, o1.id] }).count()).toBe(1)
    expect(await OrderLineItem.objects.filter({ pk: item }).count()).toBe(1)
    expect(await OrderLineItem.objects.exclude({ pk: [apple.id, o1.id] }).count()).toBe(2)
    expect(await OrderLineItem.objects.filter({ pk__isnull: false }).count()).toBe(3)
    expect(await OrderLineItem.objects.filter({ pk__isnull: true }).count()).toBe(0)
    await expect(OrderLineItem.objects.get({ pk: [apple.id, 999] })).rejects.toThrow(
      OrderLineItem.DoesNotExist,
    )
    expect(() => OrderLineItem.objects.filter({ pk: 1 }).toSQL()).toThrow(
      "'exact' lookup of 'pk' must be a tuple or a list",
    )
    expect(() => OrderLineItem.objects.filter({ pk: [1] }).toSQL()).toThrow(
      "'exact' lookup of 'pk' must have 2 elements",
    )
    expect(() => OrderLineItem.objects.filter({ pk__contains: [1, 2] }).toSQL()).toThrow(FieldError)
    expect(await OrderLineItem.objects.all().contains(item)).toBe(true)
  })

  it('pk__in with tuples (small and large lists) and with a QuerySet', async () => {
    const { apple, pear, o1, o2 } = await fixture()
    const small = await OrderLineItem.objects.filter({
      pk__in: [
        [apple.id, o1.id],
        [pear.id, o1.id],
        [pear.id, o2.id],
      ],
    })
    expect(small.map((i) => i.quantity).sort()).toEqual([1, 2])
    // Large lists use one JSON parameter on SQLite / D1 (D1 binds at most 100 parameters).
    const many: number[][] = Array.from({ length: 120 }, (_, i) => [1000 + i, 1000 + i])
    many.push([apple.id, o2.id])
    expect((await OrderLineItem.objects.filter({ pk__in: many })).map((i) => i.quantity)).toEqual([3])
    expect(await OrderLineItem.objects.filter({ pk__in: [] }).count()).toBe(0)
    const sub = OrderLineItem.objects.filter({ quantity__gte: 2 })
    expect(await OrderLineItem.objects.filter({ pk__in: sub }).count()).toBe(2)
    expect(
      await OrderLineItem.objects
        .filter({ pk__in: OrderLineItem.objects.filter({ quantity: 1 }).valuesList('pk') })
        .count(),
    ).toBe(1)
    expect(() => OrderLineItem.objects.filter({ pk__in: [1, 2] }).toSQL()).toThrow(
      'must be a collection of tuples',
    )
  })

  it('tuple comparisons gt / gte / lt / lte', async () => {
    for (const [v, n] of [
      [1, 'a'],
      [1, 'b'],
      [2, 'a'],
      [3, 'a'],
    ] as const)
      await Release.objects.create({ version: v, name: n, date: '2024-01-01' })
    const names = async (filter: Record<string, unknown>) =>
      (await Release.objects.filter(filter).orderBy('pk')).map((r) => `${r.version}${r.name}`)
    expect(await names({ pk__gt: [1, 'a', '2024-01-01'] })).toEqual(['1b', '2a', '3a'])
    expect(await names({ pk__gte: [1, 'b', '2024-01-01'] })).toEqual(['1b', '2a', '3a'])
    expect(await names({ pk__lt: [2, 'a', '2024-01-01'] })).toEqual(['1a', '1b'])
    expect(await names({ pk__lte: [2, 'a', '2024-01-01'] })).toEqual(['1a', '1b', '2a'])
  })

  it('save() updates by every pk column and inserts new keys', async () => {
    const { apple, pear, o1 } = await fixture()
    const item = await OrderLineItem.objects.get({ pk: [apple.id, o1.id] })
    item.quantity = 42
    const [, queries] = await captureQueries(() => item.save())
    expect(queries[0].sql).toMatch(/WHERE "product_id" = .+ AND "order_id" = /)
    expect(queries).toHaveLength(1)
    expect((await OrderLineItem.objects.get({ pk: [apple.id, o1.id] })).quantity).toBe(42)
    expect((await OrderLineItem.objects.get({ pk: [pear.id, o1.id] })).quantity).toBe(2)
    // a new key: UPDATE matches nothing, then INSERT
    const o3 = await Order.objects.create({ reference: 'C1' })
    const fresh = new OrderLineItem({ pk: [pear.id, o3.id], quantity: 7 })
    await fresh.save()
    expect(fresh._state.adding).toBe(false)
    expect((await OrderLineItem.objects.get({ pk: [pear.id, o3.id] })).quantity).toBe(7)
    // updateFields
    fresh.quantity = 8
    await fresh.save({ updateFields: ['quantity'] })
    expect((await OrderLineItem.objects.get({ pk: fresh.pk })).quantity).toBe(8)
    await expect(new OrderLineItem({ pk: [1, 999999] }).save({ forceUpdate: true })).rejects.toThrow(
      'Forced update did not affect any rows.',
    )
  })

  it('refreshFromDb(), only() and values()', async () => {
    const { apple, o1 } = await fixture()
    const item = await OrderLineItem.objects.get({ pk: [apple.id, o1.id] })
    await OrderLineItem.objects.filter({ pk: item.pk }).update({ quantity: 11 })
    await item.refreshFromDb()
    expect(item.quantity).toBe(11)
    const only = await OrderLineItem.objects.only('quantity').get({ pk: [apple.id, o1.id] })
    expect(only.pk).toEqual([apple.id, o1.id])
    only.quantity = 12
    await only.save()
    expect((await OrderLineItem.objects.get({ pk: [apple.id, o1.id] })).quantity).toBe(12)
    const vals = await OrderLineItem.objects.orderBy('pk').values('pk', 'quantity')
    expect(vals[0]).toEqual({ pk: [apple.id, o1.id], quantity: 12 })
    const flat = await OrderLineItem.objects.orderBy('-pk').valuesList('pk', { flat: true })
    expect(flat[flat.length - 1]).toEqual([apple.id, o1.id])
  })

  it('orders by pk, and first() / last() default to it', async () => {
    const { apple, pear, o1, o2 } = await fixture()
    expect((await OrderLineItem.objects.orderBy('pk')).map((i) => i.pk)).toEqual([
      [apple.id, o1.id],
      [apple.id, o2.id],
      [pear.id, o1.id],
    ])
    expect((await OrderLineItem.objects.first())!.pk).toEqual([apple.id, o1.id])
    expect((await OrderLineItem.objects.last())!.pk).toEqual([pear.id, o1.id])
    const seen: unknown[] = []
    for await (const i of OrderLineItem.objects.all().iterator(2)) seen.push(i.pk)
    expect(seen).toHaveLength(3)
  })

  it("Count('pk') works; other aggregates of a composite key raise", async () => {
    const { apple } = await fixture()
    expect(await OrderLineItem.objects.aggregate({ n: Count('pk') })).toEqual({ n: 3 })
    expect(
      await OrderLineItem.objects
        .all()
        .slice(0, 2)
        .aggregate({ n: Count('pk') }),
    ).toEqual({ n: 2 })
    const products = await Product.objects.annotate({ n: Count('lineItems') }).orderBy('name')
    expect(products.map((p) => [p.name, (p as any).n])).toEqual([
      ['Apple', 2],
      ['Pear', 1],
    ])
    expect(await OrderLineItem.objects.filter({ product: apple }).aggregate({ q: Sum('quantity') })).toEqual({
      q: 4,
    })
    await expect(OrderLineItem.objects.aggregate({ m: Max('pk') })).rejects.toThrow(
      'Max expression does not support composite primary keys.',
    )
    await expect(OrderLineItem.objects.aggregate({ n: Count('pk', { distinct: true }) })).rejects.toThrow(
      "COUNT(DISTINCT) doesn't support composite primary keys",
    )
    await expect(
      OrderLineItem.objects
        .all()
        .slice(0, 2)
        .aggregate({ m: Max('pk') }),
    ).rejects.toThrow('Max expression does not support composite primary keys.')
  })

  it('update() with joined filters goes through ("a", "b") IN (SELECT …)', async () => {
    const { apple } = await fixture()
    const n = await OrderLineItem.objects.filter({ product__name: 'Apple' }).update({ quantity: 50 })
    expect(n).toBe(2)
    expect((await OrderLineItem.objects.filter({ product: apple })).map((i) => i.quantity)).toEqual([50, 50])
    expect(await OrderLineItem.objects.filter({ quantity: 2 }).exists()).toBe(true)
  })

  it('delete(): instance, QuerySet, CASCADE from a member, SET_NULL on composite rows', async () => {
    const { apple, pear, o1, o2, i2 } = await fixture()
    const [n, per] = await i2.delete()
    expect([n, per]).toEqual([1, { 'composite.OrderLineItem': 1 }])
    expect(i2.pk).toEqual([null, null])
    await expect(i2.delete()).rejects.toThrow("can't be deleted because its pk attribute is set to null")
    // collector path (signal receiver) keys collected objects by tuple
    const seen: unknown[] = []
    const receiver = ({ instance }: { instance: any }) => {
      seen.push(instance.pk)
    }
    preDelete.connect(receiver, { sender: OrderLineItem })
    try {
      const coupon = await Coupon.objects.create({ code: 'X' })
      await OrderLineItem.objects.filter({ product: apple }).update({ coupon: coupon.id })
      await coupon.delete()
      expect(await OrderLineItem.objects.filter({ coupon__isnull: true }).count()).toBe(2)
      const appleId = apple.id
      await apple.delete()
      expect(seen.map((pk) => JSON.stringify(pk)).sort()).toEqual([
        JSON.stringify([appleId, o1.id]),
        JSON.stringify([appleId, o2.id]),
      ])
    } finally {
      preDelete.disconnect(receiver, OrderLineItem)
    }
    expect(await OrderLineItem.objects.count()).toBe(0)
    await OrderLineItem.objects.create({ product: pear, order: o2 })
    const [m] = await OrderLineItem.objects.filter({ order__reference: 'B142C' }).delete()
    expect(m).toBe(1)
  })

  it('bulkCreate() / bulkUpdate()', async () => {
    const products = await Product.objects.bulkCreate(
      Array.from({ length: 4 }, (_, i) => new Product({ name: `p${i}` })),
    )
    const order = await Order.objects.create({ reference: 'BULK' })
    const items = products.map((p) => new OrderLineItem({ product: p, order, quantity: 1 }))
    await OrderLineItem.objects.bulkCreate(items, { batchSize: 3 })
    expect(items.every((i) => !i._state.adding)).toBe(true)
    expect(await OrderLineItem.objects.count()).toBe(4)
    items.forEach((i, n) => {
      i.quantity = 10 + n
    })
    expect(await OrderLineItem.objects.bulkUpdate(items, ['quantity'], { batchSize: 3 })).toBe(4)
    expect((await OrderLineItem.objects.orderBy('pk')).map((i) => i.quantity)).toEqual([10, 11, 12, 13])
    await expect(OrderLineItem.objects.bulkUpdate(items, ['product'])).rejects.toThrow('primary key fields')
    await expect(OrderLineItem.objects.inBulk()).rejects.toThrow('composite primary key')
  })

  it('getOrCreate() / updateOrCreate() with a pk lookup', async () => {
    const { pear, o2 } = await fixture()
    const [a, created] = await OrderLineItem.objects.getOrCreate(
      { pk: [pear.id, o2.id] },
      { defaults: { quantity: 5 } },
    )
    expect(created).toBe(true)
    expect(a.quantity).toBe(5)
    const [b, created2] = await OrderLineItem.objects.getOrCreate({ pk: [pear.id, o2.id] })
    expect(created2).toBe(false)
    expect(b.isEqual(a)).toBe(true)
    const [c, created3] = await OrderLineItem.objects.updateOrCreate(
      { pk: [pear.id, o2.id] },
      { defaults: { quantity: 6 } },
    )
    expect([created3, c.quantity]).toEqual([false, 6])
  })

  it('fullClean() reports a duplicate key', async () => {
    const { apple, o1 } = await fixture()
    const dup = new OrderLineItem({ product: apple, order: o1 })
    await expect(dup.fullClean()).rejects.toThrow(ValidationError)
    try {
      await dup.fullClean()
    } catch (e) {
      expect((e as ValidationError).messageDict).toEqual({
        __all__: ['Order line item with this Product and Order already exists.'],
      })
    }
    const existing = await OrderLineItem.objects.get({ pk: [apple.id, o1.id] })
    await existing.fullClean()
  })

  it('relations from a composite model: selectRelated, prefetchRelated, reverse managers', async () => {
    const { apple, o1 } = await fixture()
    const items = await OrderLineItem.objects.selectRelated('product', 'order').orderBy('pk')
    expect(items.map((i) => (i.product as Product).name)).toEqual(['Apple', 'Apple', 'Pear'])
    const products = await Product.objects.prefetchRelated('lineItems').orderBy('name')
    expect(await (products[0] as any).lineItems.count()).toBe(2)
    expect((await (apple as any).lineItems.all()).length).toBe(2)
    expect(await Order.objects.filter({ lineItems__quantity: 2 }).count()).toBe(1)
    const created = await (o1 as any).lineItems.create({
      product: await Product.objects.create({ name: 'Kiwi' }),
    })
    expect(created.pk[1]).toBe(o1.id)
  })

  it('dumpData() / loadData() round-trip the pk as a list', async () => {
    const { apple, o1 } = await fixture()
    await Release.objects.create({ version: 2, name: 'beta', date: '2024-05-01', notes: 'n' })
    const dumped = await dumpData({ labels: ['composite.orderlineitem', 'composite.release'] })
    const first = dumped.find((o) => o.model === 'composite.orderlineitem')!
    expect(first.pk).toEqual([apple.id, o1.id])
    expect(first.fields).toMatchObject({ product: apple.id, order: o1.id, quantity: 1 })
    expect(dumped.find((o) => o.model === 'composite.release')!.pk).toEqual([2, 'beta', '2024-05-01'])
    await OrderLineItem.objects.all().update({ quantity: 0 })
    await Release.objects.all().delete()
    await loadData([...dumped, { model: 'composite.release', pk: '[3, "rc", "2024-06-01"]', fields: {} }])
    expect((await OrderLineItem.objects.orderBy('pk')).map((i) => i.quantity)).toEqual([1, 3, 2])
    expect((await Release.objects.orderBy('pk')).map((r) => r.pk)).toEqual([
      [2, 'beta', '2024-05-01'],
      [3, 'rc', '2024-06-01'],
    ])
  })
})
