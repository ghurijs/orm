// The same errors on every database: SQLite and D1 accept values Postgres refuses (text longer than its column, a
// UUID that isn't one); the ORM refuses them everywhere, so tests on SQLite/D1 catch what would break on Postgres.
import { ValidationError } from '@ghuri/core'
import { describe, expect, it } from 'vitest'
import { CharField, DataError, type Manager, Model, SlugField, TextField, UUIDField } from '../src/index'
import { setupTestDatabase, testBackends } from '../src/testing'

class Token extends Model({
  id: new UUIDField({ primaryKey: true, default: () => crypto.randomUUID() }),
  code: new CharField({ maxLength: 4 }),
  slug: new SlugField({ default: 'x' }),
  note: new TextField({ default: '' }),
  other: new UUIDField({ null: true, blank: true }),
}) {
  declare static objects: Manager<Token>
  static Meta = { appLabel: 'portable' }
}

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

describe.each(testBackends())('the same errors on every database (%s)', (backend) => {
  it('refuses text longer than its column with DataError, counting characters', async () => {
    const db = await setupTestDatabase({ using: backend, models: [Token] })
    try {
      await expect(Token.objects.create({ code: 'abcde' })).rejects.toThrow(
        /^value too long for type character varying\(4\)/,
      )
      await expect(Token.objects.create({ code: 'abcde' })).rejects.toBeInstanceOf(DataError)
      await Token.objects.create({ code: 'abcd' })
      await Token.objects.create({ code: 'éééé' })
      await Token.objects.create({ code: '😀😀😀😀' }) // 4 characters (8 UTF-16 units)
      await expect(Token.objects.create({ code: 'ab', slug: 's'.repeat(51) })).rejects.toBeInstanceOf(
        DataError,
      )
      await Token.objects.create({ code: 'ab', note: 'n'.repeat(10_000) }) // TextField: no limit
      await expect(Token.objects.filter({ code: 'abcd' }).update({ code: 'abcdef' })).rejects.toBeInstanceOf(
        DataError,
      )
      await expect(Token.objects.bulkCreate([new Token({ code: 'abcdefgh' })])).rejects.toBeInstanceOf(
        DataError,
      )
      const saved = await Token.objects.get({ code: 'abcd' })
      saved.code = 'abcdefg'
      // SQLite / D1: the ORM refuses it and names the field; Postgres: the database refuses it, also as DataError.
      await expect(saved.save()).rejects.toBeInstanceOf(DataError)
      if (db.connection.dialect !== 'postgresql') await expect(saved.save()).rejects.toThrow('(Token.code)')
      // Lookups compare as given: a longer value just matches nothing.
      expect(await Token.objects.filter({ code: 'abcdefg' }).count()).toBe(0)
    } finally {
      await db.teardown()
    }
  })

  it('refuses a UUID that is not one in lookups and saves, and accepts every UUID form', async () => {
    const db = await setupTestDatabase({ using: backend, models: [Token] })
    try {
      await Token.objects.create({ id: ID, code: 'a' })
      for (const bad of ['', 'nope', `${ID}x`]) {
        await expect(Token.objects.filter({ pk: bad }).first()).rejects.toBeInstanceOf(ValidationError)
        await expect(Token.objects.exclude({ pk: bad }).first()).rejects.toThrow(
          `“${bad}” is not a valid UUID.`,
        )
        await expect(Token.objects.filter({ pk__in: [ID, bad] }).count()).rejects.toBeInstanceOf(
          ValidationError,
        )
      }
      await expect(Token.objects.create({ code: 'b', other: 'nope' })).rejects.toBeInstanceOf(ValidationError)
      await expect(Token.objects.filter({ pk: ID }).update({ other: '' })).rejects.toBeInstanceOf(
        ValidationError,
      )
      expect((await Token.objects.get({ pk: ID.toUpperCase() })).code).toBe('a')
      expect((await Token.objects.get({ pk: ID.replace(/-/g, '') })).code).toBe('a')
      expect(await Token.objects.exclude({ pk: ID }).count()).toBe(0)
      expect(await Token.objects.filter({ other: null }).count()).toBe(1)
      // Text lookups take any text, as in Django.
      expect(await Token.objects.filter({ id__startswith: '0f8fad5b' }).count()).toBe(1)
    } finally {
      await db.teardown()
    }
  })

  it('reports data errors Postgres raises itself as DataError', async () => {
    const db = await setupTestDatabase({ using: backend, models: [Token] })
    try {
      if (db.connection.dialect !== 'postgresql') return
      await expect(
        db.connection.execute(
          `INSERT INTO "portable_token" ("id", "code", "slug", "note") VALUES ($1, $2, 'x', '')`,
          [ID, 'way too long'],
        ),
      ).rejects.toBeInstanceOf(DataError)
      await expect(
        db.connection.execute(`SELECT * FROM "portable_token" WHERE "id" = $1`, ['nope']),
      ).rejects.toBeInstanceOf(DataError)
    } finally {
      await db.teardown()
    }
  })
})
