# Changelog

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
