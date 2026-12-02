// `QuerySet.update()` as a compare-and-set.
//
// A plain filter is compiled into the UPDATE's own WHERE (`UPDATE t AS U0 SET … WHERE U0.x = …`), not into
// `pk IN (SELECT …)`. On Postgres that is what makes "update where status = READY, and see how many rows changed"
// safe between concurrent connections: an UPDATE that waited for another one re-checks its own WHERE against the
// new row version, but never a subquery's.
import { beforeEach, describe, expect, it } from 'vitest'
import { captureQueries, F, Q } from '../src/index'
import { backends, blogFixture, useTestDatabase } from './helpers'
import { Author, Post } from './models'
import { pgUrl, usePostgres } from './postgres-helpers'

const updates = (queries: Array<{ sql: string }>) =>
  queries.map((q) => q.sql).filter((s) => /^UPDATE /i.test(s))

describe.each(backends)('update() WHERE (%s)', (backend) => {
  useTestDatabase(backend)

  it('puts a plain filter in the UPDATE itself, and reports the rows it changed', async () => {
    const { ann } = await blogFixture()
    const [changed, queries] = await captureQueries(() =>
      Author.objects.filter({ pk: ann.pk, isActive: true }).update({ isActive: false }),
    )
    expect(changed).toBe(1)
    const [sql] = updates(queries)
    expect(sql).not.toMatch(/IN \(SELECT/i)
    expect(sql).toMatch(/WHERE/i)
    // The condition no longer holds, so the same update changes nothing.
    expect(await Author.objects.filter({ pk: ann.pk, isActive: true }).update({ isActive: false })).toBe(0)
    expect((await Author.objects.get({ pk: ann.pk })).isActive).toBe(false)
  })

  it('keeps Q objects, exclusions and F() expressions working in the direct form', async () => {
    await blogFixture()
    const before = await Post.objects.filter({ published: true }).count()
    const [changed, queries] = await captureQueries(() =>
      Post.objects
        .filter(Q({ views__gte: 10 }).or({ title__startswith: 'Life' }))
        .exclude({ published: false })
        .update({ views: F('views').add(100) }),
    )
    expect(updates(queries)[0]).not.toMatch(/IN \(SELECT/i)
    expect(changed).toBeGreaterThan(0)
    expect(changed).toBe(await Post.objects.filter({ views__gte: 100 }).count())
    expect(await Post.objects.filter({ published: true }).count()).toBe(before)
    // Unpublished posts were excluded.
    expect(await Post.objects.filter({ published: false, views__gte: 100 }).count()).toBe(0)
  })

  it('still updates through a relation, with the primary-key subquery', async () => {
    const { ann } = await blogFixture()
    const expected = await Post.objects.filter({ author: ann }).count()
    const [changed, queries] = await captureQueries(() =>
      Post.objects.filter({ author__name: 'Ann' }).update({ views: 7 }),
    )
    expect(changed).toBe(expected)
    expect(updates(queries)[0]).toMatch(/IN \(SELECT/i)
    expect(await Post.objects.filter({ views: 7 }).count()).toBe(expected)
    expect(await Post.objects.exclude({ author: ann }).filter({ views: 7 }).count()).toBe(0)
  })

  it('updates every row when there is no filter', async () => {
    await blogFixture()
    const total = await Author.objects.count()
    expect(await Author.objects.update({ bio: 'x' })).toBe(total)
    expect(await Author.objects.filter({ bio: 'x' }).count()).toBe(total)
  })
})

describe.skipIf(!pgUrl)('update() between concurrent Postgres connections', () => {
  usePostgres([Author])

  beforeEach(async () => {
    await Author.objects.all().delete()
  })

  it('lets exactly one of several simultaneous compare-and-set updates win', async () => {
    for (let round = 0; round < 25; round++) {
      const a = await Author.objects.create({ name: `claim-${round}` })
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          Author.objects.filter({ pk: a.pk, isActive: true }).update({ isActive: false }),
        ),
      )
      expect(results.reduce((n, r) => n + r, 0)).toBe(1)
    }
  })
})
