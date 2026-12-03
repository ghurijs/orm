import { FieldDoesNotExist, FieldError } from '../errors'
import type { BaseModel } from '../models/types'
import type { Dialect, Sql } from '../query/sql'
import { capfirst } from '../utils'
import { Field, type FieldDeconstruction, type FieldOptions, type FormHint } from './base'

export interface CompositePrimaryKeyOptions {
  verboseName?: string
  helpText?: string
  dbComment?: string
  /** Must be true (the default), as in Django. */
  primaryKey?: true
  /** Must be true (the default), as in Django. */
  blank?: true
  /** Must be false (the default), as in Django. */
  editable?: false
  /** Not allowed: a composite primary key has no default. */
  default?: never
  /** Not allowed: a composite primary key has no database default. */
  dbDefault?: never
  /** Not allowed: a composite primary key has no column. */
  dbColumn?: never
}

type CompositeOptions = { primaryKey: true; blank: true; editable: false }

/**
 * Django's `CompositePrimaryKey`: a virtual field, always named `pk`, whose value is the tuple of several
 * concrete fields (`PRIMARY KEY (a, b)` in the table).
 *
 * ```ts
 * class OrderLineItem extends Model({
 *   pk: new CompositePrimaryKey('product', 'order'),
 *   product: new ForeignKey(() => Product, { onDelete: CASCADE }),
 *   order: new ForeignKey(() => Order, { onDelete: CASCADE }),
 *   quantity: new IntegerField(),
 * }) {}
 * ```
 *
 * `_meta.pk` is this field and `_meta.pkFields` its member fields (which keep `primaryKey: false`).
 * `instance.pk` is an array (`[productId, orderId]`); assigning an array sets the members.
 */
export class CompositePrimaryKey extends Field<unknown[], CompositeOptions> {
  static override readonly internalType: string = 'CompositePrimaryKey'
  /** Names (or attnames) of the member fields, in key order. */
  readonly fieldNames: string[]
  override concrete = false
  override emptyStringsAllowed = false
  private _fields?: Field<any, any>[]

  constructor(...args: Array<string | CompositePrimaryKeyOptions>) {
    const last = args[args.length - 1]
    const opts: CompositePrimaryKeyOptions =
      typeof last === 'object' && last !== null ? (args.pop() as CompositePrimaryKeyOptions) : {}
    const names = args as unknown[]
    if (!names.length || !names.every((n) => typeof n === 'string') || new Set(names).size !== names.length)
      throw new TypeError('CompositePrimaryKey args must be unique strings.')
    if (names.length === 1) throw new TypeError('CompositePrimaryKey must include at least two fields.')
    const o = opts as FieldOptions
    if (o.default !== undefined) throw new TypeError('CompositePrimaryKey cannot have a default.')
    if (o.dbDefault !== undefined) throw new TypeError('CompositePrimaryKey cannot have a database default.')
    if (o.dbColumn !== undefined) throw new TypeError('CompositePrimaryKey cannot have a dbColumn.')
    if (o.editable === true) throw new TypeError('CompositePrimaryKey cannot be editable.')
    if (o.primaryKey === false) throw new TypeError('CompositePrimaryKey must be a primary key.')
    if (o.blank === false) throw new TypeError('CompositePrimaryKey must be blank.')
    super({ ...opts, primaryKey: true, blank: true, editable: false } as CompositeOptions)
    this.fieldNames = names as string[]
  }

  override getAttname(): string {
    return this.name
  }

  override getColumnName(): string {
    return ''
  }

  override clone(): this {
    const c = super.clone()
    c._fields = undefined
    return c
  }

  /** The member fields (resolved on the model this field is bound to). */
  get fields(): Field<any, any>[] {
    if (!this._fields) {
      const meta = this.model._meta
      this._fields = this.fieldNames.map((n) => {
        const f = meta.getForwardField(n)
        if (!f || f === this)
          throw new FieldDoesNotExist(
            `${meta.objectName} has no field named '${n}' (listed in its CompositePrimaryKey).`,
          )
        return f
      })
    }
    return this._fields
  }

  /** Columns of the member fields. */
  get columns(): string[] {
    return this.fields.map((f) => f.column)
  }

  get length(): number {
    return this.fieldNames.length
  }

  override hasDefault(): boolean {
    return false
  }

  override getDefault(): null {
    return null
  }

  /** The tuple of member values. */
  override valueFromObject(instance: BaseModel): unknown[] {
    return this.fields.map((f) => (instance as any)[f.attname])
  }

  override preSave(instance: BaseModel): unknown[] {
    return this.valueFromObject(instance)
  }

  /** A tuple (array), or its JSON form (`'[1, "A755H"]'`, as written by serializers). */
  override toPython(value: unknown): unknown[] {
    let v = value
    if (typeof v === 'string') v = JSON.parse(v)
    if (!Array.isArray(v)) throw new TypeError(`'${this.name}' must be a list or a tuple.`)
    if (v.length !== this.fieldNames.length)
      throw new TypeError(`'${this.name}' must have ${this.fieldNames.length} elements.`)
    return v.map((x, i) => (x === null || x === undefined ? x : this.fields[i].toPython(x)))
  }

  override toDb(): never {
    throw new FieldError(
      `The composite primary key of ${this.model?.name ?? '?'} has no single column value.`,
    )
  }

  override dbParam(_value: unknown, _dialect: Dialect): Sql {
    throw new FieldError(
      `The composite primary key of ${this.model?.name ?? '?'} has no single column value.`,
    )
  }

  override validate(): void {}

  override clean(value: unknown): unknown[] | null {
    return value === null || value === undefined ? null : this.toPython(value)
  }

  override dbType(): string | null {
    return null
  }

  override drizzleColumn(): undefined {
    return undefined
  }

  override deconstruct(): FieldDeconstruction {
    const o = this.options as CompositePrimaryKeyOptions
    const options: Record<string, unknown> = { fieldNames: [...this.fieldNames] }
    if (o.verboseName !== undefined) options.verboseName = o.verboseName
    if (o.helpText !== undefined) options.helpText = o.helpText
    if (o.dbComment !== undefined) options.dbComment = o.dbComment
    return { type: this.internalType, options }
  }

  override formHint(): FormHint {
    return { widget: 'hidden', label: capfirst(this.verboseName), required: false, disabled: true }
  }

  override jsonSchema(): Record<string, unknown> {
    let items: Record<string, unknown>[] = []
    try {
      items = this.fields.map((f) => {
        const s = f.jsonSchema()
        return { type: s.type, ...(s.format ? { format: s.format } : {}) }
      })
    } catch {}
    return {
      type: 'array',
      prefixItems: items,
      minItems: this.fieldNames.length,
      maxItems: this.fieldNames.length,
      title: capfirst(this.verboseName),
      readOnly: true,
    }
  }
}

/** Is `field` a composite primary key? */
export function isCompositePrimaryKey(field: unknown): field is CompositePrimaryKey {
  return field instanceof CompositePrimaryKey
}
