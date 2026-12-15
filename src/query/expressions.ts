import { FieldError } from '../errors'
import type { Field } from '../fields/base'
import { type Dialect, ident, Param, Sql } from './sql'

/** What expressions need from the compiler (implemented by `Scope` in compiler.ts). */
export interface CompileScope {
  readonly dialect: Dialect
  /** Column or annotation reference (`F('author__name')`). */
  compileRef(name: string): Sql
  /** Output field of a reference (no side effects). */
  refField(name: string): Field<any, any> | undefined
  compileAggregate(agg: Aggregate): Sql
  compileQ(q: QNode): Sql
  /** Plain value as a parameter, converted with `field` when given. */
  compileValue(value: unknown, field?: Field<any, any>): Sql
  /** True while compiling the `DO UPDATE` part of an upsert, where `Excluded()` is valid. */
  readonly allowExcluded?: boolean
}

export interface OrderByOptions {
  nullsFirst?: boolean
  nullsLast?: boolean
}

/**
 * How an expression is written into a migration file (Django's `deconstruct()`): the constructor's name and
 * its arguments (nested expressions stay instances). `null` for expressions that can't be serialized.
 */
export interface ExpressionDeconstruction {
  expression: string
  args: unknown[]
}

export abstract class Expression {
  abstract compile(scope: CompileScope): Sql

  /** See {@link ExpressionDeconstruction}. Used for `dbDefault` and `GeneratedField` expressions in migrations. */
  deconstruct(): ExpressionDeconstruction | null {
    return null
  }

  /**
   * The compiled expression as an outermost select-list item: the output field may wrap it so the driver returns it
   * exactly (`CAST(… AS TEXT)` for 64-bit integers on SQLite/D1). Never used inside comparisons.
   */
  selectSql(compiled: Sql, scope: CompileScope): Sql {
    const f = this.outputField(scope)
    return f ? f.selectSql(compiled, scope.dialect) : compiled
  }

  /** Does the expression refer to a column (`F()`)? A `dbDefault` can't. */
  get containsColumnReferences(): boolean {
    return false
  }

  /** The field describing the expression's result (drives value conversion). */
  outputField(_scope: CompileScope): Field<any, any> | undefined {
    return undefined
  }

  get containsAggregate(): boolean {
    return false
  }

  /** Convert a raw database value of this expression. */
  convertValue(value: unknown, scope: CompileScope): unknown {
    if (value === null || value === undefined) return null
    const f = this.outputField(scope)
    return f ? f.fromDb(value, scope.dialect) : value
  }

  add(other: unknown): CombinedExpression {
    return new CombinedExpression(this, '+', other)
  }
  sub(other: unknown): CombinedExpression {
    return new CombinedExpression(this, '-', other)
  }
  mul(other: unknown): CombinedExpression {
    return new CombinedExpression(this, '*', other)
  }
  div(other: unknown): CombinedExpression {
    return new CombinedExpression(this, '/', other)
  }
  mod(other: unknown): CombinedExpression {
    return new CombinedExpression(this, '%', other)
  }
  asc(opts: OrderByOptions = {}): OrderBy {
    return new OrderBy(this, false, opts)
  }
  desc(opts: OrderByOptions = {}): OrderBy {
    return new OrderBy(this, true, opts)
  }
}

export function toExpression(v: unknown): Expression {
  return v instanceof Expression ? v : new ValueExpression(v)
}

/** Reference to a field or annotation: `F('views')`, `F('author__username')`. */
export class FExpression extends Expression {
  constructor(readonly name: string) {
    super()
  }
  compile(scope: CompileScope): Sql {
    return scope.compileRef(this.name)
  }
  override outputField(scope: CompileScope): Field<any, any> | undefined {
    return scope.refField(this.name)
  }
  override deconstruct(): ExpressionDeconstruction {
    return { expression: 'F', args: [this.name] }
  }
  override get containsColumnReferences(): boolean {
    return true
  }
  toString(): string {
    return `F(${this.name})`
  }
}

export function F(name: string): FExpression {
  return new FExpression(name)
}

/**
 * The value a conflicting row would have inserted: `EXCLUDED."col"` in the `ON CONFLICT … DO UPDATE` of
 * `upsert()` and `bulkCreate({ updateConflicts })`. Only valid there. `F('n').add(Excluded('n'))` increments.
 */
export class ExcludedExpression extends Expression {
  constructor(readonly name: string) {
    super()
  }
  private field(scope: CompileScope): Field<any, any> {
    const f = this.name.includes('__') ? undefined : scope.refField(this.name)
    if (!f?.concrete)
      throw new FieldError(`Cannot resolve Excluded('${this.name}'): it must name a concrete field.`)
    return f
  }
  compile(scope: CompileScope): Sql {
    if (!scope.allowExcluded)
      throw new FieldError(
        "Excluded() can only be used in upsert() and in bulkCreate()'s updateFields (ON CONFLICT DO UPDATE).",
      )
    return new Sql(['EXCLUDED.']).append(ident(this.field(scope).column))
  }
  override outputField(scope: CompileScope): Field<any, any> | undefined {
    return this.field(scope)
  }
  override get containsColumnReferences(): boolean {
    return true
  }
  toString(): string {
    return `Excluded(${this.name})`
  }
}

/** `Excluded('totalUsed')`: the incoming value in an upsert's update (Postgres/SQLite `EXCLUDED.col`). */
export function Excluded(name: string): ExcludedExpression {
  return new ExcludedExpression(name)
}

/** A literal value (parameter). */
export class ValueExpression extends Expression {
  constructor(
    readonly value: unknown,
    readonly field?: Field<any, any>,
  ) {
    super()
  }
  compile(scope: CompileScope): Sql {
    return scope.compileValue(this.value, this.field)
  }
  override outputField(): Field<any, any> | undefined {
    return this.field
  }
  override deconstruct(): ExpressionDeconstruction {
    return { expression: 'Value', args: [this.value] }
  }
  override convertValue(value: unknown, scope: CompileScope): unknown {
    if (this.field) return super.convertValue(value, scope)
    if (typeof this.value === 'boolean' && (value === 0 || value === 1)) return value === 1
    return value
  }
}

export function Value(value: unknown, field?: Field<any, any>): ValueExpression {
  return new ValueExpression(value, field)
}

const INTEGER_TYPES = new Set([
  'IntegerField',
  'BigIntegerField',
  'SmallIntegerField',
  'PositiveIntegerField',
  'PositiveBigIntegerField',
  'PositiveSmallIntegerField',
  'AutoField',
  'BigAutoField',
  'SmallAutoField',
])

let floatFieldFactory: (() => Field<any, any>) | null = null
/** @internal fields/scalar.ts installs `() => new FloatField()` (no import cycle). */
export function setFloatFieldFactory(fn: () => Field<any, any>): void {
  floatFieldFactory = fn
}

type NumericKind = 'int' | 'float' | 'decimal'

/** The numeric kind of an operand: an integer / float / decimal field, or a plain JS number literal. */
function numericKind(e: Expression, scope: CompileScope): NumericKind | null {
  if (e instanceof ValueExpression && !e.field) {
    const v = e.value
    if (typeof v === 'bigint') return 'int'
    if (typeof v === 'number' && Number.isFinite(v)) return Number.isSafeInteger(v) ? 'int' : 'float'
    return null
  }
  const t = e.outputField(scope)?.internalType
  if (!t) return null
  if (INTEGER_TYPES.has(t)) return 'int'
  if (t === 'FloatField') return 'float'
  if (t === 'DecimalField') return 'decimal'
  return null
}

/** A safe integer literal (number or 64-bit bigint), which SQLite must see as an INTEGER next to an integer column. */
function integerLiteral(e: Expression): boolean {
  if (!(e instanceof ValueExpression) || e.field) return false
  const v = e.value
  return (
    (typeof v === 'number' && Number.isSafeInteger(v)) ||
    (typeof v === 'bigint' && v >= -(2n ** 63n) && v < 2n ** 63n)
  )
}

export class CombinedExpression extends Expression {
  readonly lhs: Expression
  readonly rhs: Expression
  constructor(
    lhs: unknown,
    readonly op: '+' | '-' | '*' | '/' | '%',
    rhs: unknown,
  ) {
    super()
    this.lhs = toExpression(lhs)
    this.rhs = toExpression(rhs)
  }
  compile(scope: CompileScope): Sql {
    const s = new Sql(['('])
    let lhs = this.operand(this.lhs, this.rhs, scope)
    // SQLite/D1 store a whole decimal (13.00) as INTEGER under NUMERIC affinity: dividing two such values would
    // truncate. Divide as REAL whenever a decimal is involved (Postgres divides numerics exactly).
    if (
      scope.dialect === 'sqlite' &&
      this.op === '/' &&
      (numericKind(this.lhs, scope) === 'decimal' || numericKind(this.rhs, scope) === 'decimal')
    )
      lhs = lhs.wrap('CAST(', ' AS REAL)')
    s.append(lhs)
    s.append(` ${this.op} `)
    s.append(this.operand(this.rhs, this.lhs, scope))
    s.append(')')
    return s
  }
  /**
   * SQLite/D1 drivers bind JS numbers as REAL: next to an integer operand an integer literal is cast to INTEGER, so
   * `"big" - 1` stays an exact 64-bit integer. Next to a decimal or float it stays REAL, so `13 / 3` isn't truncated.
   */
  private operand(e: Expression, other: Expression, scope: CompileScope): Sql {
    if (scope.dialect === 'sqlite' && integerLiteral(e) && numericKind(other, scope) === 'int') {
      const v = (e as ValueExpression).value
      return Sql.param(typeof v === 'bigint' ? v.toString() : v).wrap('CAST(', ' AS INTEGER)')
    }
    return e.compile(scope)
  }
  /** Django's combined output types: integer with float is a float, integer with decimal a decimal. */
  override outputField(scope: CompileScope): Field<any, any> | undefined {
    const lk = numericKind(this.lhs, scope)
    const rk = numericKind(this.rhs, scope)
    if (lk && rk && lk !== rk) {
      if ((lk === 'float' || rk === 'float') && floatFieldFactory) return floatFieldFactory()
      if (lk === 'decimal') return this.lhs.outputField(scope)
      if (rk === 'decimal') return this.rhs.outputField(scope)
    }
    if (lk === 'float' && !this.lhs.outputField(scope) && floatFieldFactory) return floatFieldFactory()
    return this.lhs.outputField(scope) ?? this.rhs.outputField(scope)
  }
  override get containsAggregate(): boolean {
    return this.lhs.containsAggregate || this.rhs.containsAggregate
  }
  override get containsColumnReferences(): boolean {
    return this.lhs.containsColumnReferences || this.rhs.containsColumnReferences
  }
  override deconstruct(): ExpressionDeconstruction | null {
    if (!this.lhs.deconstruct() || !this.rhs.deconstruct()) return null
    return { expression: 'Combined', args: [this.lhs, this.op, this.rhs] }
  }
}

/** Raw SQL with `?` placeholders: `RawSQL('LENGTH("title") > ?', [5])`. Not portable by nature. */
export class RawSQL extends Expression {
  constructor(
    readonly text: string,
    readonly params: unknown[] = [],
    readonly field?: Field<any, any>,
  ) {
    super()
  }
  compile(): Sql {
    const parts = this.text.split('?')
    const out = new Sql()
    parts.forEach((p, i) => {
      out.chunks.push(p)
      if (i < parts.length - 1) out.chunks.push(new Param(this.params[i]))
    })
    return out
  }
  override outputField(): Field<any, any> | undefined {
    return this.field
  }
  override deconstruct(): ExpressionDeconstruction {
    return { expression: 'RawSQL', args: this.params.length ? [this.text, this.params] : [this.text] }
  }
}

/** SQL function call. String arguments are field references. */
export class Func extends Expression {
  readonly args: Expression[]
  constructor(
    readonly fn: string,
    args: unknown[],
    readonly field?: Field<any, any>,
  ) {
    super()
    this.args = args.map((a) => (typeof a === 'string' ? new FExpression(a) : toExpression(a)))
  }
  protected functionName(_dialect: Dialect): string {
    return this.fn
  }
  compile(scope: CompileScope): Sql {
    const out = new Sql([`${this.functionName(scope.dialect)}(`])
    out.append(Sql.join(this.args.map((a) => a.compile(scope))))
    out.append(')')
    return out
  }
  override outputField(scope: CompileScope): Field<any, any> | undefined {
    return this.field ?? this.args[0]?.outputField(scope)
  }
  override get containsAggregate(): boolean {
    return this.args.some((a) => a.containsAggregate)
  }
  override get containsColumnReferences(): boolean {
    return this.args.some((a) => a.containsColumnReferences)
  }
  override deconstruct(): ExpressionDeconstruction | null {
    if (this.args.some((a) => !a.deconstruct())) return null
    return { expression: 'Func', args: [this.fn, this.args] }
  }
}

export const Lower = (expr: string | Expression): Func => new Func('LOWER', [expr])
export const Upper = (expr: string | Expression): Func => new Func('UPPER', [expr])
export const Coalesce = (...exprs: Array<string | Expression>): Func => new Func('COALESCE', exprs)

class LengthFunc extends Func {
  override convertValue(value: unknown): unknown {
    return value === null || value === undefined ? null : Number(value)
  }
}
export const Length = (expr: string | Expression): Func => new LengthFunc('LENGTH', [expr])

/** String concatenation; NULLs are treated as empty strings (same on both dialects). */
export class ConcatExpression extends Expression {
  readonly parts: Expression[]
  constructor(parts: unknown[]) {
    super()
    this.parts = parts.map((a) => (typeof a === 'string' ? new FExpression(a) : toExpression(a)))
  }
  compile(scope: CompileScope): Sql {
    const pieces = this.parts.map((p) => {
      const inner = p.compile(scope)
      return scope.dialect === 'postgresql'
        ? inner.wrap('COALESCE(CAST(', " AS text), '')")
        : inner.wrap('COALESCE(', ", '')")
    })
    return Sql.join(pieces, ' || ').wrap('(', ')')
  }
  override get containsColumnReferences(): boolean {
    return this.parts.some((a) => a.containsColumnReferences)
  }
  override deconstruct(): ExpressionDeconstruction | null {
    if (this.parts.some((a) => !a.deconstruct())) return null
    return { expression: 'Concat', args: this.parts }
  }
}
/** `Concat('firstName', Value(' '), 'lastName')` */
export const Concat = (...parts: unknown[]): ConcatExpression => new ConcatExpression(parts)

/** Current timestamp (as `Date`). */
export class NowExpression extends Expression {
  override deconstruct(): ExpressionDeconstruction {
    return { expression: 'Now', args: [] }
  }
  compile(scope: CompileScope): Sql {
    return scope.dialect === 'postgresql'
      ? Sql.raw('CURRENT_TIMESTAMP')
      : Sql.raw("strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
  }
  override convertValue(value: unknown): unknown {
    return value === null || value === undefined
      ? null
      : value instanceof Date
        ? value
        : new Date(String(value))
  }
}
export const Now = (): NowExpression => new NowExpression()

/**
 * Django's `DatabaseDefault`: the value of a field with a `dbDefault` (and no `default`) on a new instance. Saving
 * writes the database default (`DEFAULT` on Postgres, the `dbDefault` itself on SQLite/D1) and reads the stored
 * value back. Also usable in `update({ field: new DatabaseDefault() })`.
 */
export class DatabaseDefault extends Expression {
  compile(): Sql {
    throw new FieldError(
      'DatabaseDefault() can only be the value of a field in save(), bulkCreate() or update().',
    )
  }
  toString(): string {
    return 'DatabaseDefault()'
  }
}

/** Is `v` the database-default placeholder of an unsaved field? */
export function isDatabaseDefault(v: unknown): v is DatabaseDefault {
  return v instanceof DatabaseDefault
}

// ---- aggregates ---------------------------------------------------------------------------------

export type AggregateFunction = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX'

export interface AggregateOptions {
  distinct?: boolean
  /** Only aggregate rows matching this Q (paths relative to the queried model). */
  filter?: QNode | Record<string, unknown>
}

export class Aggregate extends Expression {
  readonly filter?: QNode
  readonly distinct: boolean
  constructor(
    readonly fn: AggregateFunction,
    readonly source: string | Expression,
    opts: AggregateOptions = {},
  ) {
    super()
    this.distinct = opts.distinct ?? false
    this.filter = opts.filter ? (opts.filter instanceof QNode ? opts.filter : Q(opts.filter)) : undefined
  }
  override get containsAggregate(): boolean {
    return true
  }
  compile(scope: CompileScope): Sql {
    return scope.compileAggregate(this)
  }
  sourceField(scope: CompileScope): Field<any, any> | undefined {
    if (this.source === '*') return undefined
    return typeof this.source === 'string' ? scope.refField(this.source) : this.source.outputField(scope)
  }
  override outputField(scope: CompileScope): Field<any, any> | undefined {
    if (this.fn === 'COUNT') return undefined
    return this.sourceField(scope)
  }
  override selectSql(compiled: Sql, scope: CompileScope): Sql {
    if (this.fn === 'COUNT' || this.fn === 'AVG') return compiled
    const f = this.sourceField(scope)
    return f ? f.selectSql(compiled, scope.dialect) : compiled
  }
  override convertValue(value: unknown, scope: CompileScope): unknown {
    if (this.fn === 'COUNT') return value === null || value === undefined ? 0 : Number(value)
    if (value === null || value === undefined) return null
    const f = this.sourceField(scope)
    if (this.fn === 'AVG') {
      if (f && f.internalType === 'DecimalField') return f.fromDb(value, scope.dialect)
      return Number(value)
    }
    if (f) {
      // A 64-bit integer field converts its sum like its values (exact in 'bigint' / 'string' mode).
      const bigInteger = typeof (f as { mode?: unknown }).mode === 'string'
      if (
        this.fn === 'SUM' &&
        !bigInteger &&
        f.internalType !== 'DecimalField' &&
        f.internalType !== 'DurationField'
      ) {
        return Number(value)
      }
      return f.fromDb(value, scope.dialect)
    }
    return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value
  }
  toString(): string {
    return `${this.fn}(${String(this.source)})`
  }
}

export const Count = (source: string | Expression = '*', opts?: AggregateOptions): Aggregate =>
  new Aggregate('COUNT', source, opts)
export const Sum = (source: string | Expression, opts?: AggregateOptions): Aggregate =>
  new Aggregate('SUM', source, opts)
export const Avg = (source: string | Expression, opts?: AggregateOptions): Aggregate =>
  new Aggregate('AVG', source, opts)
export const Min = (source: string | Expression, opts?: AggregateOptions): Aggregate =>
  new Aggregate('MIN', source, opts)
export const Max = (source: string | Expression, opts?: AggregateOptions): Aggregate =>
  new Aggregate('MAX', source, opts)

// ---- ordering -----------------------------------------------------------------------------------

export class OrderBy {
  constructor(
    readonly expression: Expression,
    readonly descending: boolean,
    readonly opts: OrderByOptions = {},
  ) {}
  reversed(): OrderBy {
    const { nullsFirst, nullsLast } = this.opts
    return new OrderBy(this.expression, !this.descending, { nullsFirst: nullsLast, nullsLast: nullsFirst })
  }
}

// ---- Q objects ----------------------------------------------------------------------------------

export type QChild = [string, unknown] | QNode

/** A tree of filter conditions combined with AND / OR and optionally negated. */
export class QNode {
  constructor(
    readonly children: QChild[] = [],
    readonly connector: 'AND' | 'OR' = 'AND',
    readonly negated = false,
  ) {}

  static from(filters: Record<string, unknown> | QNode): QNode {
    if (filters instanceof QNode) return filters
    return new QNode(Object.entries(filters))
  }

  get isEmpty(): boolean {
    return this.children.length === 0
  }

  private combine(other: QNode | Record<string, unknown>, connector: 'AND' | 'OR'): QNode {
    const o = QNode.from(other)
    if (o.isEmpty) return this
    if (this.isEmpty) return o
    return new QNode([this, o], connector)
  }

  and(...others: Array<QNode | Record<string, unknown>>): QNode {
    return others.reduce<QNode>((acc, o) => acc.combine(o, 'AND'), this)
  }

  or(...others: Array<QNode | Record<string, unknown>>): QNode {
    return others.reduce<QNode>((acc, o) => acc.combine(o, 'OR'), this)
  }

  /** Negated copy (`~Q` in Django). */
  not(): QNode {
    return new QNode(this.children, this.connector, !this.negated)
  }

  negate(): QNode {
    return this.not()
  }

  toString(): string {
    const inner = this.children
      .map((c) => (c instanceof QNode ? c.toString() : `${c[0]}=${JSON.stringify(c[1])}`))
      .join(` ${this.connector} `)
    return `${this.negated ? 'NOT ' : ''}(${inner})`
  }
}

/** `Q({ a: 1 })`, `Q({ a: 1 }).or(Q({ b: 2 }))`, `Q.not({ c: 3 })` */
export function Q(...filters: Array<Record<string, unknown> | QNode>): QNode {
  if (filters.length === 1) return QNode.from(filters[0])
  return new QNode(filters.map((f) => QNode.from(f)))
}
Q.not = (...filters: Array<Record<string, unknown> | QNode>): QNode => Q(...filters).not()
Q.and = (...filters: Array<Record<string, unknown> | QNode>): QNode =>
  new QNode(
    filters.map((f) => QNode.from(f)),
    'AND',
  )
Q.or = (...filters: Array<Record<string, unknown> | QNode>): QNode =>
  new QNode(
    filters.map((f) => QNode.from(f)),
    'OR',
  )

/** Type of `Q(...)` results. */
export type Q = QNode
