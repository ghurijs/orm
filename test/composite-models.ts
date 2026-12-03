import {
  CASCADE,
  CharField,
  CompositePrimaryKey,
  DateField,
  ForeignKey,
  IntegerField,
  Model,
  SET_NULL,
  TextField,
} from '../src/index'

export class Product extends Model({
  name: new CharField({ maxLength: 50 }),
}) {
  static Meta = { appLabel: 'composite' }
}

export class Order extends Model({
  reference: new CharField({ maxLength: 10, unique: true }),
}) {
  static Meta = { appLabel: 'composite' }
}

export class Coupon extends Model({
  code: new CharField({ maxLength: 20 }),
}) {
  static Meta = { appLabel: 'composite' }
}

/** Django's docs example: a line item keyed by (product, order). Members listed by attname. */
export class OrderLineItem extends Model({
  pk: new CompositePrimaryKey('productId', 'orderId'),
  product: new ForeignKey(() => Product, { onDelete: CASCADE, relatedName: 'lineItems' }),
  order: new ForeignKey(() => Order, { onDelete: CASCADE, relatedName: 'lineItems' }),
  quantity: new IntegerField({ default: 1 }),
  coupon: new ForeignKey(() => Coupon, { onDelete: SET_NULL, null: true, blank: true }),
}) {
  static Meta = { appLabel: 'composite' }
}

/** A key made of plain columns (by field name), integer + text + date. */
export class Release extends Model({
  pk: new CompositePrimaryKey('version', 'name', 'date'),
  version: new IntegerField(),
  name: new CharField({ maxLength: 20 }),
  date: new DateField(),
  notes: new TextField({ blank: true, default: '' }),
}) {
  static Meta = { appLabel: 'composite', ordering: ['version', 'name'] }
}

export const compositeModels = [Product, Order, Coupon, OrderLineItem, Release]
