// delete() between concurrent Postgres connections (run with TEST_DATABASE_URL, see postgres-helpers.ts).
//
// What is guaranteed:
// - the row counts are true: when several connections delete the same row at once, exactly one reports it;
// - a plain delete of a model nothing depends on (a "fast delete": one DELETE statement, no signals) is a
//   compare-and-set, like update(): its filter is in the DELETE's own WHERE, which Postgres re-checks after waiting
//   for a concurrent UPDATE of the row.
//
// What is not (as in Django): a delete that has to collect rows first (the model has cascades, protected or
// set-null relations, or delete signal receivers) reads the rows and then deletes them by primary key, so a filter
// is not re-checked between the two, and every caller that collected a row sends its delete signals even when
// another connection removed it first. Claim such a row with update() before deleting it.
import { beforeEach, describe, expect, it } from 'vitest'
import { atomic } from '../src/index'
import { Author, allModels, Comment, Post } from './models'
import { pgUrl, usePostgres } from './postgres-helpers'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Hold a row changed inside an open transaction, run `waiter` (which blocks on the row lock), then commit. Returns
 * what the waiter got once the change was committed under it.
 */
async function behindUncommitted<T>(change: () => Promise<unknown>, waiter: () => Promise<T>): Promise<T> {
  let changed!: () => void
  let commit!: () => void
  const isChanged = new Promise<void>((r) => {
    changed = r
  })
  const mayCommit = new Promise<void>((r) => {
    commit = r
  })
  const tx = atomic(async () => {
    await change()
    changed()
    await mayCommit
  })
  await isChanged
  const waiting = waiter()
  await sleep(150) // the waiter's statement has reached the row lock
  commit()
  await tx
  return waiting
}

describe.skipIf(!pgUrl)('delete() between concurrent Postgres connections', () => {
  usePostgres(allModels)

  beforeEach(async () => {
    await Comment.objects.all().delete()
    await Post.objects.all().delete()
    await Author.objects.all().delete()
  })

  const makePost = async () => {
    const author = await Author.objects.create({ name: 'Ann' })
    return Post.objects.create({ title: 'p', slug: 'p', author })
  }

  it('reports a row deleted by several connections at once exactly once (collected delete)', async () => {
    for (let round = 0; round < 25; round++) {
      const a = await Author.objects.create({ name: `solo-${round}` })
      const results = await Promise.all(
        Array.from({ length: 8 }, () => Author.objects.filter({ pk: a.pk }).delete()),
      )
      expect(results.reduce((n, [total]) => n + total, 0)).toBe(1)
    }
  })

  it('reports a row deleted by several connections at once exactly once (fast delete)', async () => {
    const post = await makePost()
    for (let round = 0; round < 25; round++) {
      const c = await Comment.objects.create({ post, text: 'x' })
      const results = await Promise.all(
        Array.from({ length: 8 }, () => Comment.objects.filter({ pk: c.pk }).delete()),
      )
      expect(results.reduce((n, [total]) => n + total, 0)).toBe(1)
    }
  })

  it('a fast delete re-checks its filter after waiting for a concurrent update', async () => {
    const post = await makePost()
    const c = await Comment.objects.create({ post, text: 'ready' })
    const [deleted] = await behindUncommitted(
      () => Comment.objects.filter({ pk: c.pk }).update({ text: 'taken' }),
      () => Comment.objects.filter({ pk: c.pk, text: 'ready' }).delete(),
    )
    expect(deleted).toBe(0)
    expect((await Comment.objects.get({ pk: c.pk })).text).toBe('taken')
  })

  it('an update re-checks its filter after waiting for a concurrent update', async () => {
    const a = await Author.objects.create({ name: 'Ann' })
    const changed = await behindUncommitted(
      () => Author.objects.filter({ pk: a.pk }).update({ isActive: false }),
      () => Author.objects.filter({ pk: a.pk, isActive: true }).update({ bio: 'claimed' }),
    )
    expect(changed).toBe(0)
    expect((await Author.objects.get({ pk: a.pk })).bio).toBe('')
  })
})
