# Changelog

## 0.1.0-alpha.17

> **Upgrade check: plain annotations in grouped queries.** On SQLite and D1, a `values(...)` query with an aggregate
> now returns one row per value of every plain annotation it selects. Before, those annotations were left out of
> `GROUP BY`, so the rows were merged and the annotation's value was an arbitrary one. Queries that also ran on
> Postgres give the same rows as before.
>
> **Upgrade check: aggregates added before `values()`.** `annotate({ n: Count('id') }).values('published', 'n')` now
> gives one row per object on every database, as in Django. SQLite and D1 grouped it by the selected fields. For one
> row per value, put `values()` first: `values('published').annotate({ n: Count('id') })`.
>
> **Upgrade check: `aggregate()` on a grouped query** works on the groups.
> `values('published').annotate({ n: Count('id') }).aggregate({ m: Max('n') })` used one group per object, so `m` was
> always 1. Aggregating a field that is not part of the groups (`Sum('views')` there) raises `FieldError`; drop the
> grouping or aggregate its annotations.

- **`GROUP BY` for annotations used in `values()`**:
  `Order.objects.annotate({ day: … }).values('day').annotate({ n: Count('id') })` groups by the expression, as in
  Django. It had no `GROUP BY`: SQLite and D1 silently returned one row with the total of everything, Postgres raised
  an error. Works with bound parameters, together with fields, in `orderBy()`, `filter()`, `count()` and as a value
  subquery. Plain annotations added after `values()` are grouped by too.
- `exists()` on a grouped query no longer fails on Postgres.
- **`aggregate()` after `values()`** reads the grouped rows, joined groups included, and after
  `values('a').distinct()` the distinct rows (it counted every row).
- **Aggregates added before (or without) `values()`** are computed per object in every query: `values()` with only
  annotations, ordering or filtering by an aggregate that is not selected, `exists()`, value subqueries, `update()`
  and `delete()`. These gave one merged row or raised an error. On Postgres, annotations, ordering and filters through
  a foreign key work in those queries too.
- `aggregate()` works on a queryset filtered by an aggregate annotation.

## 0.1.0-alpha.16

> **Upgrade check: the same errors on every database.** Two mistakes that only failed on Postgres now fail on SQLite
> and D1 too, so your tests catch them: saving text longer than a `CharField`'s `maxLength` (or a `SlugField`,
> `EmailField`, `URLField`, `FileField`) raises `DataError`, and a `UUIDField` value that is not a UUID (`''`,
> `'nope'`) in a filter, exclude or save raises `ValidationError` (“nope” is not a valid UUID.), as in Django. Look
> for `exclude({ pk: maybeId ?? '' })`-style code and for values cut to the wrong length.

- **Constraint and index conditions as filters**: `{ type: 'unique', fields, name, condition: Q({ isDefault: true }) }`,
  `{ type: 'check', check: Q({ qty__gte: 0 }), name }` and index `condition: Q(...)`, compiled for each database
  (`true` on Postgres, `1` on SQLite/D1), as Django's `UniqueConstraint` / `CheckConstraint`. Strings stay raw SQL.
  Migrations write them as `Q(...)` (`Q` is exported from `@ghuri/orm/migrations`).
- **Too-long text fails everywhere**: SQLite and D1 refuse text longer than its `varchar(n)` column with
  `DataError`, as Postgres does (characters counted like Postgres).
- **Invalid UUIDs fail everywhere**: `UUIDField` validates strings in lookups and saves (`ValidationError`).
- Postgres data errors (value too long, invalid input syntax, out of range: SQLSTATE class 22) are `DataError`
  instead of `DatabaseError`, as in Django.

## 0.1.0-alpha.15

- **Fetch modes** (Django 6.1): `QuerySet.fetchMode(FETCH_PEERS)` loads a foreign key or one-to-one object for every
  instance of a result the first time any of them reads it (one query instead of one per instance, shared by concurrent
  reads); `FETCH_RAISE` makes such a read reject with `FieldFetchBlocked`; `FETCH_ONE` is the default. Objects loaded
  for an instance get its mode. Exported: `FETCH_ONE`, `FETCH_PEERS`, `FETCH_RAISE`, `FetchMode`, `FieldFetchBlocked`.
- **Repeated-query warning**: with `DEBUG`, a request that runs the same `SELECT` five times or more logs a warning that
  names the statement. `REPEATED_QUERY_WARNING` sets the threshold; `false` turns it off.

## 0.1.0-alpha.14

> **Upgrade check: 64-bit values above 2^53.** A `BigIntegerField`, `PositiveBigIntegerField` or `BigAutoField`
> (including the implicit `id`) in the default `mode: 'number'` now raises `DataError` when a row holds a value
> beyond `Number.MAX_SAFE_INTEGER` (9007199254740991), instead of silently returning a rounded number. Every read of
> such a row fails: `get()`, `first()`, iteration, admin changelists (`count()` and `exists()` still work). Tables
> with Snowflake ids, Twitter/Discord ids or other systems' 64-bit keys are the usual case. Fix: give the field
> `mode: 'bigint'` (JS `bigint`) or `mode: 'string'`, or leave the column out with `defer()`/`only()`.

- **Unbounded `DecimalField`**: `new DecimalField({ maxDigits: null, decimalPlaces: null })` is Postgres' plain
  `numeric` (Django's `max_digits=None, decimal_places=None`), exact at any size in filters, ordering, `Sum` and
  `Avg`; `decimal` on SQLite/D1. Leaving both options out still means `numeric(20, 2)`. `makemigrations` detects
  bounded ↔ unbounded changes.
- **64-bit integer modes**: `BigIntegerField`, `PositiveBigIntegerField` and `BigAutoField` take
  `mode: 'number' | 'bigint' | 'string'`, and the value type follows it. `'bigint'` and `'string'` are exact over the
  whole 64-bit range on SQLite, D1 and Postgres (keys, foreign keys, many-to-many, filters, ordering, aggregates,
  annotations, `values()`, bulk writes, upserts, fixtures); `toJSON()` writes a `bigint` as its digit string.
- **`DataError`** (Django's name) instead of silent rounding: in the default `mode: 'number'`, reading or writing a
  64-bit value beyond `Number.MAX_SAFE_INTEGER` (see the upgrade check above); on SQLite/D1, saving a decimal with
  more than 15 significant digits (lookups compare such values without raising).
- Decimals: values are saved rounded to `decimalPlaces` on their digits (half away from zero, as Postgres) instead of
  through `Number#toFixed`, which lost digits on large values and rounded `2.675` down; lookup values are compared
  as given, not rounded (as Django 4.2+); JS numbers count with their 15 real digits (`1.1 * 1.1` is `'1.21'`);
  strings are normalised (`'007.50'` → `'7.50'`) and may use exponents (`'1e-7'`); `NaN` and `Infinity` are rejected.
- `DecimalValidator` follows Django: trailing zeros count as decimal places (`'1.500'` has 3), singular messages.
- Arithmetic follows Django's output types: an integer combined with a float is a float, with a decimal a decimal.
  On SQLite/D1 a division involving a decimal is done in REAL, so whole decimals (stored as INTEGER there) aren't
  truncated (`13.00 / qty`).
- Integer lookups with values outside the column's range compare instead of raising (Django 5's overflow lookups):
  `exact` and `gt` above the range match nothing, `lt` above it matches every non-null row, `in` drops such values.
  Saving such a value, or a `bigint` literal outside the 64-bit range in an expression, raises `DataError`.
- fix: on SQLite/D1, integer literals next to integer columns (`F('n').sub(1)`) are bound as integers; drivers bound
  them as floats, which turned large 64-bit values into rounded floats. Next to decimals and floats they stay REAL,
  so decimal division isn't truncated.
- fix: `filter({ x: qs.valuesList('y', { flat: true }) })` (a scalar subquery) was a syntax error.
- fix: on SQLite/D1, filtering on a decimal annotation that is an expression (`F('total').div(F('qty'))`,
  `F('price').add(1)`, `Sum('price')` in HAVING) matched nothing: the value was compared as text with a number. It
  is now compared as a number. Likewise a 64-bit value beyond 2^53 compared with an integer expression
  (`F('views').sub(1)`) is compared as an integer.
- Integer lookups with a fractional bound follow Django 5 (`gt`/`lte` round down, `gte`/`lt` round up, `exact` matches
  nothing, `in` drops it); Postgres refused such a bound before.
- Drizzle queries (`getDrizzle()`, `Model.table()`) convert 64-bit fields and keys by their `mode`. On SQLite and D1, whose
  drivers hand drizzle a rounded number beyond 2^53, reading such a value raises `DataError` instead of returning it.
- fix: `Min`/`MaxValueValidator` compare 64-bit values exactly; fixtures no longer round a `bigint`.

## 0.1.0-alpha.13

- **Fix:** `values('createdAt__date').annotate({ n: Count('id') })` (and `__year`, `__month`, …) grouped by the raw column,
  so each distinct timestamp got its own row. It groups by the transformed value, also when the query is a subquery.
- `orderBy('createdAt__date')` and the other date transforms work; they raised `FieldError`.

## 0.1.0-alpha.12

- Hono 5: the `hono` peer and dev dependency is now `^5.0.0`, and `engines.node` is `>=22.12` (Hono 5 needs it). Apps
  must upgrade `hono` with this release.

## 0.1.0-alpha.11

- **Database defaults that are expressions** (Django 5.0's `db_default`): `dbDefault: Now()`, `Value(…)`,
  `new Func(…)`, `Concat(…)`, `Lower`/`Upper` or `new RawSQL('gen_random_uuid()')`, emitted as `DEFAULT (…)` and
  written into migration files as code (`dbDefault: Now()`, imported from `@ghuri/orm/migrations`); changes are
  detected by `makemigrations`. A dbDefault can't refer to columns.
- **Database defaults are now used on insert** (Django's `DatabaseDefault`): a new instance holds `DatabaseDefault`
  for a field with a `dbDefault` and no `default`; `save()`, `create()`, `bulkCreate()` and `upsert()` write `DEFAULT`
  (Postgres) or the default expression (SQLite, D1) and read the stored value back with `RETURNING`. A primary key
  with a `dbDefault` is generated by the database: `save()` no longer sends `id = NULL` or tries an `UPDATE` first.
  `update({ f: new DatabaseDefault() })` resets a column, and `fullClean()` skips such values in its unique checks.
  Before, such fields were inserted as `NULL` / `''`.
- **`GeneratedField`** (Django 5.0): `new GeneratedField({ expression, outputField, dbPersist })` creates
  `GENERATED ALWAYS AS (…) STORED` / `VIRTUAL` (virtual: SQLite and D1 only). It is never written; `update()`,
  `bulkUpdate()`, `upsert()` and `save({ updateFields })` refuse it, and inserts and `save()` read the computed value
  back (`save()` with `UPDATE … RETURNING`, so no `refreshFromDb()` is needed). Migrations add it to tables with rows,
  keep it through SQLite table rebuilds, rename it, and refuse to change its definition (remove and re-add it).
- fix: on SQLite, adding a NOT NULL field with a plain `dbDefault` to a table with rows filled them with `NULL` and
  failed; existing rows now get the default.

## 0.1.0-alpha.10

- **Upserts.** `bulkCreate(objs, { updateConflicts: true, uniqueFields, updateFields })` as in Django 4.1: rows that
  conflict on `uniqueFields` (`'pk'` allowed, including composite keys) update `updateFields` in the same statement,
  and primary keys are set on every instance, inserted or updated (Django 5.0). Beyond Django, `updateFields` may be
  an object of expressions, and the new `Model.objects.upsert(row, { conflict, update, where?, returning? })` inserts
  one row or updates the one it conflicts with in a single `INSERT … ON CONFLICT (…) DO UPDATE SET … [WHERE …]
  RETURNING …` on D1, SQLite and Postgres. `Excluded('field')` (new) is the incoming value and `F('field')` the
  existing one, so `update: { n: F('n').add(Excluded('n')) }` is a race-free counter; `where` skips the update (for
  example a replayed event), and the stored row comes back (an instance, an object of the `returning` fields, or
  `null` when skipped). No signals are sent.

## 0.1.0-alpha.9

- **Composite primary keys** (Django 5.2's `CompositePrimaryKey`): `pk: new CompositePrimaryKey('productId', 'orderId')`
  creates `PRIMARY KEY (a, b)` tables on D1, SQLite and Postgres. `instance.pk` is an array; `_meta.pkFields`,
  `_meta.isCompositePk` and `_meta.isPkField()` are new. `filter({ pk: [1, 'A755H'] })`, `pk__in` (lists of arrays or
  a QuerySet), `pk__gt` / `gte` / `lt` / `lte` / `isnull`, `orderBy('pk')`, `values('pk')` and `Count('pk')` work;
  `save()`, `delete()`, `refreshFromDb()`, `update()`, `bulkCreate()`, `bulkUpdate()`, cascades and fixtures use every
  key column. `makemigrations` / `CreateModel` serialise the key; changing a table to or from a composite key, or its
  members, is refused with a clear error, as in Django. New system checks `models.E042`, `fields.E100` and
  `fields.E347` (relations to a composite-key model are not supported yet; `ForeignObject` does not exist).
  Existing models are unaffected.

## 0.1.0-alpha.8

- fix: a plain `delete()` re-checks its filter on Postgres. A delete of a model nothing depends on is one `DELETE`
  statement; its filter sat in `pk IN (SELECT …)`, which Postgres does not re-check after waiting for a concurrent
  `UPDATE` of the row, so `filter({ pk, status: 'READY' }).delete()` could remove a row another connection had just
  moved out of `READY`. The filter is now in the `DELETE`'s own `WHERE` (`DELETE FROM t AS "U0" WHERE "U0".x = …`),
  as `update()`'s has been since 0.1.0-alpha.7.
- Not changed, and the same as Django: a delete that has to collect rows first (the model has cascades, protected
  or set-null relations, or delete signal receivers) reads the rows and then deletes them by primary key, so its
  filter is not re-checked in between, and every caller that collected a row sends its delete signals even when
  another connection removed the row first. Claim such a row with `update()` before deleting it.

## 0.1.0-alpha.7

- fix: `QuerySet.update()` is a reliable compare-and-set on Postgres. Two connections running
  `filter({ pk, status: 'READY' }).update({ status: 'RUNNING' })` at the same moment could both get `1` back, so
  code that claims a row that way (the `@ghuri/tasks` database backend, for one) could run it twice. A plain
  filter is now written into the UPDATE's own `WHERE` (`UPDATE t AS "U0" SET … WHERE "U0".x = …`), which Postgres
  re-checks after waiting for a concurrent update; before, the conditions sat in a `pk IN (SELECT …)` subquery,
  which it does not re-check. Filters that need a join, an annotation, an aggregate or a slice still use the
  subquery. SQLite, D1 and PGlite were not affected: they run one statement at a time.

## 0.1.0-alpha.6

- fix: a cascading delete no longer fails on D1 when rows it deletes point at each other through `SET_NULL`,
  `SET_DEFAULT` or `SET()` (for example deleting a tenant whose entries point at its parties). D1 commits every
  statement on its own, so a deferred foreign key is checked right after each `DELETE`, and the collector could
  delete the parties before the entries. Those links now count when ordering the deletes (unless they would
  contradict a `CASCADE` link or form a loop); a row being deleted is nulled first, as Django does, whenever its
  table isn't deleted before the row it points at.

## 0.1.0-alpha.5

- Swappable models (Django's `Meta.swappable`): `static Meta = { swappable: 'SETTING' }` (a dotted name reads a
  nested setting, `'AGENTS.CONVERSATION_MODEL'`). When the setting names another model, `_meta.swapped` returns
  that label and the model is not installed: it is left out of `apps.getModels()`, the autodetector and test
  databases, its relations are not reverse relations of their targets, and its managers throw `Manager isn't
  available; '<label>' has been swapped for '<other>'`. Nothing changes while the setting is unset or names the
  model itself. New: `getSwappableModel(setting, default?)`, `getSwappableLabel()`, `readSwappableSetting()`.
- Swappable markers for migrations (Django's `to=settings.X` / `swappable_dependency()`), from
  `@ghuri/orm/migrations`: `swappableModel(setting, default?)` as a field's `to`, read as the label the setting
  names when the migration runs, and `swappableDependency(setting, default?)`, which depends on the migration
  creating that model (else the app's first; ignored for the migration's own app; `__first__` when the creating
  migration depends on this one; never an inconsistent history for an applied migration). The loader skips a
  swapped model's operations (`CreateModel` with `options.swappable` and later operations on it).
  `makemigrations` writes `swappableModel()` / `swappableDependency()` for relations to a model named by a
  swappable setting (for example `auth.User`) and records `swappable` in `CreateModel` options; existing migration
  files are unchanged and still load. Also exported: `SwappableReference`, `isSwappableReference()`,
  `swappableDependencyInfo()`, `withoutSwappedModels()`.

## 0.1.0-alpha.4

- fix: concurrent `atomic()` blocks on one SQLite (better-sqlite3) or PGlite connection no longer fail with
  `cannot start a transaction within a transaction` (SQLite) or silently share one transaction (PGlite: a
  rollback in one block undid the other's writes). These backends share one connection per process, so each
  connection now has a FIFO lock: an outermost transaction (`atomic()`, `connection.transaction()`,
  `connection.batch()`) holds it until COMMIT/ROLLBACK and concurrent ones queue. Nested `atomic()` and other
  code in the block's own async context keep using the transaction (savepoints) without waiting.
- fix: on SQLite and PGlite, queries outside `atomic()` from another async context wait for an open
  transaction instead of running inside it (they saw its uncommitted rows, and its rollback discarded their
  writes). PostgreSQL (postgres.js, a pooled connection per transaction) and D1 (no interactive transactions)
  are unchanged.
- docs: the README's Testing section says `captureQueries` is imported from `@ghuri/orm` (it was described
  under `@ghuri/orm/testing`); new README notes on transaction concurrency for SQLite / PGlite.

## 0.1.0-alpha.3

- Managers follow JavaScript shadowing: a property of a more-derived class (for example a getter that returns a
  manager) hides a parent's manager of the same name, instead of the parent's manager being bound over it.

## 0.1.0-alpha.2

- `none()` used as a subquery (`filter({ author__in: Author.objects.none() })`) matched every row because the compiler ignored `isNone`; it now matches nothing, also in `update()` / fast `delete()` paths that compile a primary-key subquery.

## 0.1.0-alpha.1

- fix(testing): `setupTestDatabase({ using: "d1" })` works with Miniflare 5 (pinned by wrangler 4.160+) by converting v4-style options with `convertV4MiniflareOptions` when available.
- Testing: `TestDatabase.flush()` sends `postMigrate` for every installed app after deleting the rows (like `ghuri flush`), so post-migrate data such as `auth` permissions is recreated; `flush({ inhibitPostMigrate: true })` opts out. `setupTestDatabase()` also sends `postMigrate` when no installed app has migrations. New `emitPostMigrate(using)` export.
- `makemigrations <app>` writes the initial migration of an app that has no `migrations/` directory (the app's live models were left in the old state, so nothing was detected).
- Historical states ignore unresolved relations of unmigrated apps (e.g. a test app's ForeignKey to `auth.User` while `auth`'s first migration is applied) instead of failing `migrate`.
- `pglite({ dataDir })` creates the data directory (and parents) on first connect.

## 0.1.0-alpha.0 (unreleased)

- Models: `Model({...})` factory with inferred instance types, `BaseModel`, `_meta` (Options), abstract models,
  app label assignment through `apps.onPopulate`, lazy relation targets.
- Fields of ARCHITECTURE §5.2 with validators, `deconstruct()`, `formHint()`, `jsonSchema()` and portable
  value conversion (SQLite/D1 and PostgreSQL).
- QuerySet / Manager: lazy, immutable, thenable; all lookups and date transforms, `Q`, `F`, aggregates,
  annotations with GROUP BY via `values()`, select/prefetch related, bulk operations.
- Relations: FK / one-to-one / M2M accessors and related managers, ORM-emulated `onDelete`, signals.
- Adapters: `d1()`, `postgres()` (main entry), `sqlite()` (`/sqlite`), `pglite()` (`/pglite`); `atomic()`,
  `onCommit()`, `connections`, `getDrizzle()`, drizzle tables per dialect.
- Schema editors for SQLite and PostgreSQL (`/migrations`); `setupTestDatabase()` (`/testing`) for SQLite,
  PGlite and D1 (Miniflare); `getObjectOr404()`.
- Migrations (`@ghuri/orm/migrations`): `Migration`, `operations` (`CreateModel`, `DeleteModel`, `RenameModel`,
  `AlterModelTable`, `AlterModelOptions`, `AddField`, `RemoveField`, `AlterField`, `RenameField`, `AddIndex`,
  `RemoveIndex`, `AddConstraint`, `RemoveConstraint`, `AlterUniqueTogether`, `RunSQL`, `RunCode`),
  `ProjectState` / `StateApps` historical models, `MigrationLoader` (AppConfig.migrations modules or files on
  disk, cross-app dependencies, `__first__` / `__latest__`, squashed migrations, conflict detection),
  `MigrationExecutor` (targets, `fake`, `fakeInitial`, atomic per migration: transaction or one D1 batch),
  `MigrationRecorder` (`ghuri_migrations`), `MigrationAutodetector` with interactive / non-interactive
  questioners, `MigrationWriter` (formatted TypeScript + `migrations/index.ts`).
- Schema editors: `addField` / `removeField` / `alterField` / `renameField` / `renameModel` /
  `alterUniqueTogether`, SQLite table rebuild that keeps data and works on D1, check constraints on SQLite,
  PostgreSQL ALTERs (type, null, default, unique, FK, index, check).
- Programmatic API: `makeMigrations`, `migrate`, `showMigrations`, `sqlMigrate`, `sqlMigrateAll`; data API:
  `dumpData`, `loadData`, `flushDatabase`, `copyData`.
- `@ghuri/orm/commands` (Node): `makemigrations`, `migrate`, `showmigrations`, `sqlmigrate` (incl. `--all
  --out` for `wrangler d1 migrations apply`), `dumpdata`, `loaddata`, `copydata`, `flush`;
  `registerOrmCommands()`.
- `preMigrate` / `postMigrate` signals (main entry).
- `setupTestDatabase()` runs app migrations when present (`migrateOrCreateTables`), else creates tables.
