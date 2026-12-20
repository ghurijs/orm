import { describe, expect, it } from 'vitest'
import { Avg, Coalesce, Concat, Count, F, Lower, Max, Q, Sum, Value } from '../src/index'
import { backends, blogFixture, useTestDatabase } from './helpers'
import { Author, Post } from './models'

// Fixture: Ann has two published posts (views 10 and 25); Bob has two drafts (views 3 and 0).
describe.each(backends)('aggregate() on grouped queries (%s)', (backend) => {
  useTestDatabase(backend)

  it('aggregates over the groups, by field and by annotation', async () => {
    await blogFixture()
    await Post.objects.filter({ slug: 'draft' }).update({ published: true })
    const spec = { most: Max('n'), avg: Avg('n'), views: Sum('total'), groups: Count('*') }
    const byField = Post.objects.values('published').annotate({ n: Count('id'), total: Sum('views') })
    expect(await byField.aggregate(spec)).toEqual({ most: 3, avg: 2, views: 38, groups: 2 })
    const byAnnotation = Post.objects
      .annotate({ who: Concat('author__name', Value('!')) })
      .values('who')
      .annotate({ n: Count('id'), total: Sum('views') })
    expect(await byAnnotation.aggregate(spec)).toEqual({ most: 2, avg: 2, views: 38, groups: 2 })
    expect(await byAnnotation.aggregate({ last: Max('who') })).toEqual({ last: 'Bob!' })
    // Also when the aggregate, or the group, is no longer selected; and per group with a bare values().
    expect(await byAnnotation.values('who').aggregate({ m: Max('n') })).toEqual({ m: 2 })
    expect(await byAnnotation.values('n').aggregate({ m: Max('who') })).toEqual({ m: 'Bob!' })
    expect(
      await Post.objects
        .values()
        .annotate({ n: Count('id') })
        .aggregate({ m: Max('n'), c: Count('pk') }),
    ).toEqual({ m: 1, c: 4 })
  })

  it('filters, slices and joined groups', async () => {
    await blogFixture()
    const grouped = Post.objects.values('author__name').annotate({ total: Sum('views') })
    expect(await grouped.filter({ total__gt: 5 }).aggregate({ s: Sum('total'), c: Count('*') })).toEqual({
      s: 35,
      c: 1,
    })
    expect(
      await grouped
        .orderBy('total')
        .slice(0, 1)
        .aggregate({ s: Sum('total') }),
    ).toEqual({ s: 3 })
    expect(await grouped.aggregate({ last: Max('author__name') })).toEqual({ last: 'Bob' })
    const byAuthor = Post.objects.values('author').annotate({ n: Count('id') })
    expect(await byAuthor.aggregate({ c: Count('authorId') })).toEqual({ c: 2 })
  })

  it('refuses a field the groups do not have', async () => {
    await blogFixture()
    const grouped = Post.objects.values('published').annotate({ n: Count('id') })
    await expect(grouped.aggregate({ s: Sum('views') })).rejects.toThrow(
      "Cannot aggregate over 'views' on a grouped queryset: the groups only have published, n.",
    )
    const perYear = Post.objects.values('createdAt__year').annotate({ n: Count('id') })
    expect(await perYear.aggregate({ years: Count('createdAt__year') })).toEqual({ years: 1 })
    await expect(perYear.aggregate({ y: Max('createdAt__year') })).rejects.toThrow('Cannot aggregate over')
  })

  it('values().distinct() aggregates the distinct rows', async () => {
    await blogFixture()
    const distinct = Post.objects.values('published').distinct()
    expect(await distinct.aggregate({ c: Count('published'), all: Count('*') })).toEqual({ c: 2, all: 2 })
    expect(await distinct.aggregate({ views: Sum('views') })).toEqual({ views: 38 })
    const counts = Post.objects.values('author').annotate({ n: Count('id') })
    expect(
      await counts
        .values('n')
        .distinct()
        .aggregate({ c: Count('n') }),
    ).toEqual({ c: 1 })
  })

  it('aggregates after a filter on an aggregate annotation', async () => {
    await blogFixture()
    const posts = Post.objects.annotate({ n: Count('id'), tagged: Count('tags') })
    expect(await posts.filter({ n: 1 }).aggregate({ c: Count('*'), s: Sum('views') })).toEqual({
      c: 4,
      s: 38,
    })
    expect(await posts.filter({ tagged__gt: 1 }).aggregate({ c: Count('*') })).toEqual({ c: 1 })
  })
})

describe.each(backends)('aggregates added before values() are per object (%s)', (backend) => {
  useTestDatabase(backend)

  it('one row per object, whatever is selected', async () => {
    await blogFixture()
    const posts = Post.objects
      .annotate({ who: Coalesce(Lower('author__name'), Value('none')), n: Count('id'), v: Sum('views') })
      .orderBy('slug')
    expect(await posts.values('published', 'n')).toEqual([
      { published: false, n: 1 },
      { published: true, n: 1 },
      { published: false, n: 1 },
      { published: true, n: 1 },
    ])
    expect(await posts.valuesList('who', 'v')).toEqual([
      ['bob', 0],
      ['ann', 10],
      ['bob', 3],
      ['ann', 25],
    ])
    expect(await posts.valuesList('n', { flat: true })).toEqual([1, 1, 1, 1])
    expect(await posts.values('author__name', 'n').count()).toBe(4)
    // values() followed by another aggregate groups by the values, as before.
    expect(
      await posts
        .orderBy('who')
        .values('who')
        .annotate({ m: Count('id') }),
    ).toEqual([
      { who: 'ann', m: 2 },
      { who: 'bob', m: 2 },
    ])
  })

  it('counts joined rows per object', async () => {
    await blogFixture()
    const posts = Post.objects.annotate({ n: Count(F('tags__id')) }).orderBy('author__name', 'slug')
    expect(await posts.valuesList('slug', 'n')).toEqual([
      ['hello-ghuri', 2],
      ['typed-orm', 1],
      ['draft', 0],
      ['life-notes', 1],
    ])
  })

  it('orders and filters by an aggregate that is not selected', async () => {
    await blogFixture()
    const posts = Post.objects.annotate({ v: Sum('views') })
    expect(await posts.orderBy('-v').valuesList('slug', { flat: true })).toEqual([
      'typed-orm',
      'hello-ghuri',
      'life-notes',
      'draft',
    ])
    const busy = posts.filter({ v__gt: 5 }).orderBy('slug')
    expect(await busy.valuesList('slug', { flat: true })).toEqual(['hello-ghuri', 'typed-orm'])
    const mixed = posts.filter(Q({ v__gt: 20 }).or({ author__name: 'Bob' })).orderBy('slug')
    expect(await mixed.valuesList('slug', { flat: true })).toEqual(['draft', 'life-notes', 'typed-orm'])
  })

  it('exists(), value subqueries, update() and delete()', async () => {
    await blogFixture()
    const busy = Post.objects.annotate({ v: Sum('views') }).filter({ v__gt: 5 })
    expect(await busy.exists()).toBe(true)
    expect(await busy.filter({ v__gt: 500 }).exists()).toBe(false)
    expect(await Post.objects.filter({ id__in: busy.values('id') }).count()).toBe(2)
    const names = Author.objects.filter({ id__in: busy.values('author') }).valuesList('name', { flat: true })
    expect(await names).toEqual(['Ann'])
    expect(await busy.update({ title: F('slug') })).toBe(2)
    expect(await Post.objects.filter({ title: 'typed-orm' }).count()).toBe(1)
    expect((await busy.delete())[0]).toBeGreaterThanOrEqual(2)
    expect(await Post.objects.orderBy('slug').valuesList('slug', { flat: true })).toEqual([
      'draft',
      'life-notes',
    ])
  })

  it('model instances: annotations and ordering through a join', async () => {
    await blogFixture()
    const posts = await Post.objects
      .annotate({ who: Concat('author__name', Value('!')), n: Count('id') })
      .orderBy('who', '-author__age', 'slug')
    expect(posts.map((p: any) => [p.slug, p.who, p.n])).toEqual([
      ['hello-ghuri', 'Ann!', 1],
      ['typed-orm', 'Ann!', 1],
      ['draft', 'Bob!', 1],
      ['life-notes', 'Bob!', 1],
    ])
    const related = await Post.objects
      .selectRelated('author')
      .annotate({ n: Count('id') })
      .get({ slug: 'draft' })
    expect((await related.author).name).toBe('Bob')
  })
})
