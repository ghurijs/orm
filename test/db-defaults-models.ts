import {
  CharField,
  Concat,
  DateTimeField,
  F,
  Func,
  GeneratedField,
  IntegerField,
  Lower,
  Model,
  Now,
  RawSQL,
  Upper,
  UUIDField,
  Value,
} from '../src/index'

/** Database defaults: an expression, a plain value, a value expression. */
export class Event extends Model({
  name: new CharField({ maxLength: 50, default: 'event' }),
  createdAt: new DateTimeField({ dbDefault: Now() }),
  status: new CharField({ maxLength: 20, dbDefault: 'new' }),
  priority: new IntegerField({ dbDefault: Value(3) }),
  code: new CharField({ maxLength: 20, dbDefault: Lower(Concat(Value('EV-'), Value('X'))) }),
}) {
  static Meta = { appLabel: 'dbdef' }
}

/** A primary key filled by the database (Prisma's `@default(dbgenerated(…))`), per dialect. */
export class PgToken extends Model({
  key: new UUIDField({ primaryKey: true, dbDefault: new RawSQL('gen_random_uuid()') }),
  name: new CharField({ maxLength: 20 }),
}) {
  static Meta = { appLabel: 'dbdef' }
}
export class LiteToken extends Model({
  key: new CharField({
    primaryKey: true,
    maxLength: 32,
    dbDefault: new Func('lower', [new Func('hex', [new Func('randomblob', [Value(16)])])]),
  }),
  name: new CharField({ maxLength: 20 }),
}) {
  static Meta = { appLabel: 'dbdef' }
}

/** Stored generated columns (every backend). */
export class LineItem extends Model({
  sku: new CharField({ maxLength: 20 }),
  priceCents: new IntegerField(),
  quantity: new IntegerField({ default: 1 }),
  totalCents: new GeneratedField({
    expression: F('priceCents').mul(F('quantity')),
    outputField: new IntegerField(),
    dbPersist: true,
  }),
  label: new GeneratedField({
    expression: Upper(F('sku')),
    outputField: new CharField({ maxLength: 20 }),
    dbPersist: true,
  }),
}) {
  static Meta = { appLabel: 'dbdef' }
}

/** A virtual generated column: SQLite and D1 only (Postgres has no VIRTUAL before 18). */
export class Measure extends Model({
  widthMm: new IntegerField(),
  heightMm: new IntegerField(),
  areaMm2: new GeneratedField({
    expression: F('widthMm').mul(F('heightMm')),
    outputField: new IntegerField(),
    dbPersist: false,
  }),
}) {
  static Meta = { appLabel: 'dbdef' }
}
