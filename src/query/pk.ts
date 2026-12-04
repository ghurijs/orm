import type { Field } from '../fields/base'
import type { Options } from '../models/options'
import type { BaseModel } from '../models/types'
import { isDatabaseDefault } from './expressions'
import { type Dialect, ident, Sql } from './sql'

/**
 * Primary-key helpers shared by save(), the deletion collector, bulk operations and the compiler. They treat a
 * single-column primary key and a `CompositePrimaryKey` alike: a composite value is an array with one entry per
 * member field.
 */

/** The member values of a primary-key value (`[v]` for a single-column key). */
export function pkParts(meta: Options, value: unknown): unknown[] {
  return meta.isCompositePk
    ? ((value as unknown[] | null | undefined) ?? meta.pkFields.map(() => null))
    : [value]
}

/** Is the primary key of `obj` set (every member non-null, none left to a database default)? Django's `_is_pk_set()`. */
export function isPkSet(obj: BaseModel): boolean {
  const meta = (obj.constructor as unknown as { _meta: Options })._meta
  return pkParts(meta, obj.pk).every((v) => v !== null && v !== undefined && !isDatabaseDefault(v))
}

/** A primitive key for Maps / Sets: composite values (arrays) become their JSON form. */
export function pkKey(value: unknown): unknown {
  return Array.isArray(value) ? JSON.stringify(value) : value
}

/** Two primary-key values are equal (element-wise for composite values). */
export function pkEquals(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i])
  return a === b
}

function column(field: Field<any, any>, alias?: string | null): Sql {
  return alias ? ident(alias, field.column) : ident(field.column)
}

/** `"id"` or `("a", "b")`: the primary-key columns as one SQL value (row value for composite keys). */
export function pkColumnsSql(meta: Options, alias?: string | null): Sql {
  const cols = meta.pkFields.map((f) => column(f, alias))
  return cols.length === 1 ? cols[0] : Sql.join(cols).wrap('(', ')')
}

/** `"id" = ?` or `"a" = ? AND "b" = ?` for one primary-key value. */
export function pkMatch(meta: Options, value: unknown, dialect: Dialect, alias?: string | null): Sql {
  const parts = pkParts(meta, value)
  return Sql.join(
    meta.pkFields.map((f, i) =>
      new Sql().append(column(f, alias)).append(' = ').append(f.dbParam(parts[i], dialect)),
    ),
    ' AND ',
  )
}

/** `"id" IN (?, ?)` or `("a" = ? AND "b" = ?) OR (…)` for several primary-key values. */
export function pkIn(meta: Options, values: unknown[], dialect: Dialect, alias?: string | null): Sql {
  if (!values.length) return Sql.raw('1 = 0')
  if (!meta.isCompositePk) {
    const pk = meta.pk
    return new Sql()
      .append(column(pk, alias))
      .append(' IN (')
      .append(Sql.join(values.map((v) => pk.dbParam(v, dialect))))
      .append(')')
  }
  return Sql.join(
    values.map((v) => pkMatch(meta, v, dialect, alias).wrap('(', ')')),
    ' OR ',
  )
}

/** Query parameters a primary-key value takes (1, or the number of members). */
export function pkWidth(meta: Options): number {
  return meta.pkFields.length || 1
}
