import { describe, expect, it } from 'vitest'
import { Coalesce, Concat, Count, F, Func, Lower, Max, Q, RawSQL, Sum, Value } from '../src/index'
import { backends, blogFixture, useTestDatabase } from './helpers'
import { Author, Post } from './models'

// Fixture: Ann has two published posts (views 10 and 25); Bob has two drafts (views 3 and 0), one without a category.
describe.each(backends)('GROUP BY annotations used in values() (%s)', (backend) => {
  useTestDatabase(backend)

  it('groups by one annotation', async () => {
    await blogFixture()
    const rows = await Post.objects
      .annotate({ who: Lower('author__name') })
      .values('who')
      .annotate({ n: Count('id'), total: Sum('views') })
      .orderBy('who')
    expect(rows).toEqual([
      { who: 'ann', n: 2, total: 35 },
      { who: 'bob', n: 2, total: 3 },
    ])
    expect(
      await Post.objects
        .annotate({ who: F('author__name') })
        .valuesList('who')
        .annotate({ n: Count('id') })
        .orderBy('-who'),
    ).toEqual([
      ['Bob', 2],
      ['Ann', 2],
    ])
  })

  it('groups by an annotation plus a field', async () => {
    await blogFixture()
    await Post.objects.filter({ slug: 'draft' }).update({ published: true })
    const rows = await Post.objects
      .annotate({ who: Lower('author__name') })
      .values('who', 'published')
      .annotate({ n: Count('id') })
      .orderBy('who', 'published')
    expect(rows).toEqual([
      { who: 'ann', published: true, n: 2 },
      { who: 'bob', published: false, n: 1 },
      { who: 'bob', published: true, n: 1 },
    ])
  })

  it('groups by an annotation with bound parameters', async () => {
    await blogFixture()
    const rows = await Post.objects
      .annotate({ cat: Coalesce('category__parent__name', Value('none')) })
      .values('cat')
      .annotate({ n: Count('id') })
      .orderBy('-n')
    expect(rows).toEqual([
      { cat: 'none', n: 3 },
      { cat: 'Tech', n: 1 },
    ])
    const raw = await Post.objects
      .annotate({ big: new RawSQL('CASE WHEN "views" >= ? THEN ? ELSE ? END', [10, 'big', 'small']) })
      .values('big', 'author__name')
      .annotate({ n: Count('id') })
      .orderBy('big')
    expect(raw).toEqual([
      { big: 'big', author__name: 'Ann', n: 2 },
      { big: 'small', author__name: 'Bob', n: 2 },
    ])
  })

  it('orders by the annotation: by name, F(), and when it is not selected', async () => {
    await blogFixture()
    const grouped = Post.objects
      .annotate({ who: Concat('author__name', Value('!')) })
      .values('who')
      .annotate({ n: Count('id'), total: Sum('views') })
    const ann = { who: 'Ann!', n: 2, total: 35 }
    const bob = { who: 'Bob!', n: 2, total: 3 }
    expect(await grouped.orderBy('who')).toEqual([ann, bob])
    expect(await grouped.orderBy('-who')).toEqual([bob, ann])
    expect(await grouped.orderBy(F('who').desc())).toEqual([bob, ann])
    expect(await grouped.orderBy('n', F('who').desc({ nullsLast: true }))).toEqual([bob, ann])
    expect(await grouped.values('total').orderBy('-who')).toEqual([{ total: 3 }, { total: 35 }])
  })

  it('filters groups, also when one condition mixes the annotation and an aggregate', async () => {
    await blogFixture()
    const grouped = Post.objects
      .annotate({ who: Concat('author__name', Value('!')) })
      .values('who')
      .annotate({ total: Sum('views') })
      .orderBy('who')
    expect(await grouped.filter({ who: 'Bob!' })).toEqual([{ who: 'Bob!', total: 3 }])
    expect(await grouped.filter({ total__gt: 5 })).toEqual([{ who: 'Ann!', total: 35 }])
    expect(await grouped.filter(Q({ total__gt: 5 }).or({ who: 'Bob!' }))).toEqual([
      { who: 'Ann!', total: 35 },
      { who: 'Bob!', total: 3 },
    ])
  })

  it('never groups by an aggregate, even one hidden behind F()', async () => {
    await blogFixture()
    const rows = await Post.objects
      .annotate({ who: Lower('author__name') })
      .values('who')
      .annotate({ n: Count('id') })
      .annotate({ twice: F('n').mul(2), last: Max('views') })
      .values('who', 'n', 'twice', 'last')
      .orderBy('who')
    expect(rows).toEqual([
      { who: 'ann', n: 2, twice: 4, last: 25 },
      { who: 'bob', n: 2, twice: 4, last: 3 },
    ])
  })

  it('groups by plain annotations added after values(), as Django does', async () => {
    await blogFixture()
    const expected = [
      { published: false, who: 'bob', n: 2 },
      { published: true, who: 'ann', n: 2 },
    ]
    const published = Post.objects.values('published').orderBy('published')
    expect(await published.annotate({ who: Lower('author__name'), n: Count('id') })).toEqual(expected)
    expect(await published.annotate({ n: Count('id') }).annotate({ who: Lower('author__name') })).toEqual(
      expected,
    )
    // The extra annotation splits the groups.
    expect(await published.annotate({ len: new Func('LENGTH', ['slug']), n: Count('id') }).count()).toBe(4)
  })

  it('groups by constants and by every column with a bare values()', async () => {
    await blogFixture()
    expect(
      await Post.objects
        .annotate({ kind: Value('post'), raw: new RawSQL("'x'") })
        .values('kind', 'raw', 'published')
        .annotate({ n: Count('id') })
        .orderBy('published'),
    ).toEqual([
      { kind: 'post', raw: 'x', published: false, n: 2 },
      { kind: 'post', raw: 'x', published: true, n: 2 },
    ])
    const all = await Author.objects
      .annotate({ low: Coalesce('email', Value('none')) })
      .values()
      .annotate({ n: Count('posts') })
      .orderBy('name')
    expect(all.map((a) => [a.name, a.low, a.n])).toEqual([
      ['Ann', 'ann@example.com', 2],
      ['Bob', 'bob@example.com', 2],
      ['Cid', 'none', 0],
    ])
  })

  it('groups by a 64-bit integer expression (read as text on SQLite/D1)', async () => {
    const { ann, bob } = await blogFixture()
    const rows = await Post.objects
      .annotate({ key: F('author__id').mul(2) })
      .values('key')
      .annotate({ n: Count('id') })
      .orderBy('-key')
    expect(rows).toEqual([
      { key: bob.id * 2, n: 2 },
      { key: ann.id * 2, n: 2 },
    ])
  })

  it('count(), exists(), slices and an empty table', async () => {
    const grouped = Post.objects
      .annotate({ who: Concat('author__name', Value('!')) })
      .values('who')
      .annotate({ n: Count('id') })
    expect(await grouped.all()).toEqual([])
    expect(await grouped.count()).toBe(0)
    await blogFixture()
    expect(await grouped.count()).toBe(2)
    expect(await grouped.filter({ n__gt: 2 }).count()).toBe(0)
    expect(await grouped.filter({ n__gt: 1 }).exists()).toBe(true)
    expect(await grouped.filter({ n__gt: 2 }).exists()).toBe(false)
    const byField = Post.objects.values('published').annotate({ n: Count('id') })
    expect(await byField.filter({ n__gt: 1 }).exists()).toBe(true)
    expect(await grouped.orderBy('who').slice(1, 5)).toEqual([{ who: 'Bob!', n: 2 }])
    expect(await grouped.orderBy('who').slice(1, 5).count()).toBe(1)
  })

  it('works as a value subquery', async () => {
    await blogFixture()
    const busy = Post.objects
      .annotate({ who: Concat('author__name', Value('')) })
      .values('who')
      .annotate({ total: Sum('views') })
      .filter({ total__gt: 5 })
    const names = (qs: any) => qs.orderBy('name').valuesList('name', { flat: true })
    expect(await names(Author.objects.filter({ name__in: busy.values('who') }))).toEqual(['Ann'])
    expect(await names(Author.objects.exclude({ name__in: busy.values('who') }))).toEqual(['Bob', 'Cid'])
    const top = busy.orderBy('-who').values('who').slice(0, 1)
    expect(await names(Author.objects.filter({ name__in: top }))).toEqual(['Ann'])
  })
})
