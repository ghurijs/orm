import { createApp, defineSettings, path, tryGetContext } from '@ghuri/core'
import { createTestClient } from '@ghuri/core/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FETCH_PEERS } from '../src/index'
import { blogFixture, useTestDatabase } from './helpers'
import { Post } from './models'

async function authorNames(peers: boolean): Promise<string[]> {
  const posts = await (peers ? Post.objects.fetchMode(FETCH_PEERS) : Post.objects.all()).orderBy('id')
  const names: string[] = []
  for (const p of posts) names.push((await p.author).name)
  return names
}

const urls = [
  path('loop/', async (c) => c.json(await authorNames(false))),
  path('peers/', async (c) => c.json(await authorNames(true))),
]

function client(extra: Record<string, unknown>) {
  const settings = defineSettings(() => ({
    SECRET_KEY: 'test',
    INSTALLED_APPS: [],
    ROOT_URLCONF: urls,
    ALLOWED_HOSTS: ['*'],
    DATABASES: tryGetContext()?.settings.DATABASES,
    ...extra,
  }))
  return createTestClient(createApp(settings, { checks: false }))
}

describe('repeated query warning', () => {
  useTestDatabase('sqlite')
  afterEach(() => vi.restoreAllMocks())

  it('warns in DEBUG when one request runs the same SELECT at least 5 times', async () => {
    await blogFixture()
    for (let i = 0; i < 2; i++)
      await Post.objects.create({
        title: `p${i}`,
        slug: `p${i}`,
        author: await Post.objects.first().then((p) => p!.author),
      })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await client({ DEBUG: true }).get('/loop/')
    expect(res.status).toBe(200)
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain('GET /loop/ ran the same query several times (7 queries in all):')
    expect(message).toMatch(/ {2}6× SELECT .*"tests_author"/)
    expect(message).toContain('fetchMode(FETCH_PEERS)')
  })

  it('stays quiet when the relation loads in one query, below the threshold, without DEBUG, or when off', async () => {
    await blogFixture()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await (await client({ DEBUG: true }).get('/peers/')).json()).toEqual(['Ann', 'Ann', 'Bob', 'Bob'])
    await client({ DEBUG: true }).get('/loop/') // 4 author queries: under 5
    await client({ DEBUG: false, REPEATED_QUERY_WARNING: 2 }).get('/loop/')
    await client({ DEBUG: true, REPEATED_QUERY_WARNING: false }).get('/loop/')
    expect(warn).not.toHaveBeenCalled()
    await client({ DEBUG: true, REPEATED_QUERY_WARNING: 3 }).get('/loop/')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('4× SELECT')
  })
})
