import {
  BigAutoField,
  BigIntegerField,
  CASCADE,
  CharField,
  DecimalField,
  ForeignKey,
  IntegerField,
  type Manager,
  type ManyRelatedManager,
  ManyToManyField,
  Model,
  PositiveBigIntegerField,
  type RelatedManager,
} from '../src/index'

/** Unbounded and bounded decimals. */
export class Ledger extends Model({
  name: new CharField({ maxLength: 20 }),
  amount: new DecimalField({ maxDigits: null, decimalPlaces: null }),
  price: new DecimalField({ maxDigits: 30, decimalPlaces: 4, null: true }),
  qty: new IntegerField({ default: 1 }),
}) {
  static Meta = { appLabel: 'numeric' }
}

/** 64-bit integers in each mode, with a bigint primary key. */
export class Counter extends Model({
  id: new BigAutoField({ mode: 'bigint' }),
  views: new BigIntegerField({ mode: 'bigint', default: 0 }),
  label: new BigIntegerField({ mode: 'string', null: true }),
  plain: new BigIntegerField({ null: true }),
  positive: new PositiveBigIntegerField({ mode: 'bigint', null: true }),
}) {
  static Meta = { appLabel: 'numeric', ordering: ['id'] }
  declare static objects: Manager<Counter>
  declare hitSet: RelatedManager<Hit>
}

/** A foreign key to a bigint primary key. */
export class Hit extends Model({
  counter: new ForeignKey(() => Counter, { onDelete: CASCADE, relatedName: 'hitSet' }),
  n: new IntegerField({ default: 1 }),
}) {
  static Meta = { appLabel: 'numeric' }
}

/** A many-to-many to a bigint primary key (fixtures read its through table). */
export class Board extends Model({
  name: new CharField({ maxLength: 20 }),
  counters: new ManyToManyField(() => Counter, { relatedName: 'boards', blank: true }),
}) {
  static Meta = { appLabel: 'numeric' }
  declare static objects: Manager<Board>
  declare counters: ManyRelatedManager<Counter>
}

export const numericModels = [Ledger, Counter, Hit, Board]
