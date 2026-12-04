import {
  BigIntegerField,
  CASCADE,
  CharField,
  CompositePrimaryKey,
  DateTimeField,
  DecimalField,
  ForeignKey,
  IntegerField,
  Model,
} from '../src/index'

export class Shop extends Model({
  domain: new CharField({ maxLength: 100, unique: true }),
}) {
  static Meta = { appLabel: 'upsert' }
}

/** A monthly usage counter: one row per (shop, month), bumped on every event. */
export class Usage extends Model({
  shop: new ForeignKey(() => Shop, { onDelete: CASCADE }),
  monthYyyymm: new IntegerField(),
  totalUsed: new IntegerField({ default: 0 }),
  overageCount: new IntegerField({ default: 0 }),
  lastEventId: new CharField({ maxLength: 40, null: true, blank: true }),
  updatedAt: new DateTimeField({ autoNow: true }),
}) {
  static Meta = { appLabel: 'upsert', uniqueTogether: [['shop', 'monthYyyymm']] }
}

/** A natural composite key, as a webhook would write it. */
export class StoreOrder extends Model({
  pk: new CompositePrimaryKey('shop', 'orderId'),
  shop: new ForeignKey(() => Shop, { onDelete: CASCADE }),
  orderId: new BigIntegerField(),
  total: new DecimalField({ maxDigits: 10, decimalPlaces: 2 }),
  events: new IntegerField({ default: 1 }),
}) {
  static Meta = { appLabel: 'upsert' }
}

export const upsertModels = [Shop, Usage, StoreOrder]
