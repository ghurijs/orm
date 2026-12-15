import type { BaseModel } from '../models/types'
import { Expression } from '../query/expressions'
import type { Dialect, Sql } from '../query/sql'
import { Field, type FieldDeconstruction, type FieldOptions, type FormHint } from './base'

export interface GeneratedFieldOptions<T = any>
  extends Omit<FieldOptions<T>, 'default' | 'dbDefault' | 'editable' | 'blank' | 'null'> {
  /** The SQL expression the database computes (`F('price').mul(F('quantity'))`). Columns of this row only. */
  expression: Expression
  /** The field describing the column type and value conversion (`new DecimalField({ … })`). */
  outputField: Field<T, any>
  /**
   * `true`: a stored column (`GENERATED ALWAYS AS (…) STORED`). `false`: computed when read (`VIRTUAL`, SQLite and
   * D1 only; Postgres doesn't support it).
   */
  dbPersist: boolean
}

/**
 * Django's `GeneratedField`: a column the database computes from other columns of the same row
 * (`GENERATED ALWAYS AS (expression)`). It is never written by `save()`, `create()`, `bulkCreate()`, `upsert()` or
 * `update()`; the computed value is read back after every insert and `save()`.
 *
 * ```ts
 * total: new GeneratedField({
 *   expression: F('price').mul(F('quantity')),
 *   outputField: new DecimalField({ maxDigits: 12, decimalPlaces: 2 }),
 *   dbPersist: true,
 * })
 * ```
 */
export class GeneratedField<T = any> extends Field<T, GeneratedFieldOptions<T>> {
  static internalType = 'GeneratedField'
  override generated = true
  readonly expression: Expression
  readonly outputField: Field<T, any>
  readonly dbPersist: boolean

  constructor(options: GeneratedFieldOptions<T>) {
    const o = (options ?? {}) as GeneratedFieldOptions<T> & FieldOptions<T>
    if (!(o.expression instanceof Expression))
      throw new TypeError('GeneratedField requires an expression (for example F(…), Func(…) or RawSQL(…)).')
    if (!(o.outputField instanceof Field)) throw new TypeError('GeneratedField requires an outputField.')
    if (o.dbPersist !== true && o.dbPersist !== false)
      throw new TypeError('GeneratedField.dbPersist must be true or false.')
    if (o.default !== undefined) throw new TypeError('GeneratedField cannot have a default.')
    if (o.dbDefault !== undefined) throw new TypeError('GeneratedField cannot have a database default.')
    if (o.primaryKey) throw new TypeError('GeneratedField cannot be a primary key.')
    if (o.expression.containsAggregate) throw new TypeError('GeneratedField cannot contain aggregates.')
    super({ ...o, editable: false, blank: true, null: true } as GeneratedFieldOptions<T>)
    this.expression = o.expression
    this.outputField = o.outputField
    this.dbPersist = o.dbPersist
  }

  /** The output field's type, so lookups, serializers and forms treat the value like the output field's. */
  override get internalType(): string {
    return this.outputField.internalType
  }

  override dbType(dialect: Dialect): string | null {
    return this.outputField.dbType(dialect)
  }
  override toPython(value: unknown): T {
    return this.outputField.toPython(value)
  }
  override toDb(value: T | null | undefined, dialect: Dialect): unknown {
    return this.outputField.toDb(value, dialect)
  }
  override fromDb(value: unknown, dialect: Dialect): T | null {
    return this.outputField.fromDb(value, dialect)
  }
  override getPrepValue(value: unknown): unknown {
    return this.outputField.getPrepValue(value)
  }
  override dbParam(value: unknown, dialect: Dialect): Sql {
    return this.outputField.dbParam(value, dialect)
  }
  override selectSql(column: Sql, dialect: Dialect): Sql {
    return this.outputField.selectSql(column, dialect)
  }
  override getDefault(): T | null {
    return null
  }
  override preSave(instance: BaseModel, _add: boolean): unknown {
    return (instance as any)[this.attname]
  }
  override formHint(): FormHint {
    return { ...this.outputField.formHint(), readOnly: true } as FormHint
  }

  override clone(): this {
    const copy = super.clone()
    ;(copy as any).outputField = this.outputField.clone()
    return copy
  }

  override deconstruct(): FieldDeconstruction {
    const base = super.deconstruct()
    const options: Record<string, unknown> = { ...base.options }
    for (const k of ['editable', 'blank', 'null', 'expression', 'outputField', 'dbPersist']) delete options[k]
    const out = this.outputField.deconstruct()
    return {
      type: 'GeneratedField',
      options: {
        expression: this.expression,
        outputField: { type: out.type, ...out.options },
        dbPersist: this.dbPersist,
        ...options,
      },
    }
  }
}
