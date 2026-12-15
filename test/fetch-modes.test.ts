import { beforeEach, describe, expect, it } from 'vitest'
import {
  captureQueries,
  connections,
  FETCH_ONE,
  FETCH_PEERS,
  FETCH_RAISE,
  FieldFetchBlocked,
  type QuerySet,
} from '../src/index'
import { backends, blogFixture, useTestDatabase } from './helpers'
import { Author, allModels, type Category, Post, Profile } from './models'
import { pgUrl, usePostgres } from './postgres-helpers'

async function readAll<T>(objs: T[], read: (o: T) => Promise<unknown>): Promise<unknown[]> {
  const out: unknown[] = []
  for (const o of objs) {
    try {
      out.push(await read(o))
    } catch (err) {
      out.push(err)
    }
  }
  return out
}

function fetchModeTests(): void {
  it('FETCH_ONE (the default) runs one query per instance', async () => {
    await blogFixture()
    for (const qs of [Post.objects.all(), Post.objects.fetchMode(FETCH_ONE)] as QuerySet<Post>[]) {
      const posts = await qs.orderBy('id')
      const [authors, queries] = await captureQueries(() =>
        readAll(posts, async (p) => (await p.author).name),
      )
      expect(authors).toEqual(['Ann', 'Ann', 'Bob', 'Bob'])
      expect(queries.length).toBe(4)
    }
  })

  it('FETCH_PEERS loads a forward foreign key for every instance of the result in one query', async () => {
    await blogFixture()
    const posts = await Post.objects.fetchMode(FETCH_PEERS).orderBy('id')
    const [authors, queries] = await captureQueries(() => readAll(posts, async (p) => (await p.author).name))
    expect(authors).toEqual(['Ann', 'Ann', 'Bob', 'Bob'])
    expect(queries.length).toBe(1)
    expect(queries[0].sql).toMatch(/IN|json_each|ANY/)
    // Cached: synchronous reads now.
    expect((posts[3].author as Author).name).toBe('Bob')

    // A nullable key: null needs no query, the others load together.
    const [categories, q2] = await captureQueries(() =>
      readAll(posts, async (p) => ((await p.category) as Category | null)?.name ?? null),
    )
    expect(categories).toEqual(['JS', 'Tech', 'Life', null])
    expect(q2.length).toBe(1)

    // Related objects get the mode: the categories are peers of each other (js.parent, tech.parent, life.parent).
    const cats = posts.map((p) => p.category as Category | null).filter(Boolean) as Category[]
    expect(cats.every((c) => c._state.fetchMode === FETCH_PEERS)).toBe(true)
    const [parents, q3] = await captureQueries(() =>
      readAll(cats, async (c) => ((await c.parent) as Category | null)?.name ?? null),
    )
    expect(parents).toEqual(['Tech', null, null])
    expect(q3.length).toBe(1)
  })

  it('FETCH_PEERS shares one query between concurrent reads', async () => {
    await blogFixture()
    const posts = await Post.objects.fetchMode(FETCH_PEERS).orderBy('id')
    const [authors, queries] = await captureQueries(() =>
      Promise.all(posts.map(async (p) => (await p.author).name)),
    )
    expect(authors).toEqual(['Ann', 'Ann', 'Bob', 'Bob'])
    expect(queries.length).toBe(1)
  })

  it('FETCH_PEERS loads a reverse one-to-one for every instance, caching the missing ones', async () => {
    const { ann, cid } = await blogFixture()
    await Profile.objects.create({ author: ann, website: 'https://ann.example' })
    await Profile.objects.create({ author: cid, website: 'https://cid.example' })
    const authors = await Author.objects.fetchMode(FETCH_PEERS)
    const [sites, queries] = await captureQueries(() =>
      readAll(authors, async (a) => ((await a.profile) as Profile).website),
    )
    expect(sites[0]).toBe('https://ann.example')
    expect(sites[1]).toBeInstanceOf(Profile.DoesNotExist)
    expect(sites[2]).toBe('https://cid.example')
    expect(queries.length).toBe(1)
    const [, again] = await captureQueries(() => readAll(authors, async (a) => await a.profile))
    expect(again.length).toBe(0)
  })

  it('FETCH_PEERS reaches instances loaded by selectRelated, related managers and prefetchRelated', async () => {
    const { ann, bob } = await blogFixture()
    await Profile.objects.create({ author: ann })
    await Profile.objects.create({ author: bob })

    // selectRelated: the joined authors are peers.
    const posts = await Post.objects.selectRelated('author').fetchMode(FETCH_PEERS).orderBy('id')
    const authors = posts.map((p) => p.author as Author)
    const [, q1] = await captureQueries(() => readAll(authors, async (a) => await a.profile))
    expect(q1.length).toBe(1)

    // A related manager's results inherit the owner's mode.
    const author = await Author.objects.fetchMode(FETCH_PEERS).get({ name: 'Ann' })
    const own = await author.posts.all()
    expect(own.every((p) => p._state.fetchMode === FETCH_PEERS)).toBe(true)
    const [, q2] = await captureQueries(() => readAll(own, async (p) => await p.category))
    expect(q2.length).toBe(1)

    // prefetchRelated: posts prefetched for several authors come from one query and are peers.
    const withPosts = await Author.objects.fetchMode(FETCH_PEERS).prefetchRelated('posts')
    const [lists, q0] = await captureQueries(() =>
      Promise.all(withPosts.map(async (a) => await a.posts.all())),
    )
    expect(q0.length).toBe(0)
    const all = lists.flat()
    expect(all.length).toBe(4)
    const [, q3] = await captureQueries(() => readAll(all, async (p) => await p.category))
    expect(q3.length).toBe(1)
  })

  it('FETCH_RAISE refuses to load a related object that is not loaded yet', async () => {
    await blogFixture()
    const post = await Post.objects.fetchMode(FETCH_RAISE).get({ slug: 'hello-ghuri' })
    await expect(post.author).rejects.toBeInstanceOf(FieldFetchBlocked)
    await expect(post.author).rejects.toThrow('Fetching of Post.author blocked.')
    const author = await Author.objects.fetchMode(FETCH_RAISE).get({ name: 'Ann' })
    await expect(author.profile).rejects.toThrow('Fetching of Author.profile blocked.')
    // Loaded up front: fine. A null key needs no query: fine.
    const joined = await Post.objects
      .selectRelated('author')
      .fetchMode(FETCH_RAISE)
      .get({ slug: 'hello-ghuri' })
    expect(((await joined.author) as Author).name).toBe('Ann')
    const draft = await Post.objects.fetchMode(FETCH_RAISE).get({ slug: 'draft' })
    expect(await draft.category).toBeNull()
    // The joined author carries the mode on.
    await expect((joined.author as Author).profile).rejects.toBeInstanceOf(FieldFetchBlocked)
  })

  it('fetchMode() is chainable from managers and checks its argument', async () => {
    expect(Post.objects.fetchMode(FETCH_PEERS).filter({ published: true }).state.fetchMode).toBe(FETCH_PEERS)
    expect(() => Post.objects.fetchMode('FETCH_PEERS' as any)).toThrow(
      /expects FETCH_ONE, FETCH_PEERS or FETCH_RAISE/,
    )
    expect(String(FETCH_PEERS)).toBe('FETCH_PEERS')
  })
}

describe.each(backends)('fetch modes (%s)', (backend) => {
  useTestDatabase(backend)
  fetchModeTests()
})

// A real server: pooled connections, so concurrent peer reads really overlap (TEST_DATABASE_URL, see postgres-helpers).
describe.skipIf(!pgUrl)('fetch modes (real Postgres)', () => {
  usePostgres(allModels)
  beforeEach(async () => {
    const tables = allModels.filter((m) => m._meta.managed).map((m) => `"${m._meta.dbTable}"`)
    await (await connections.get()).execute(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE`)
  })
  fetchModeTests()
})
