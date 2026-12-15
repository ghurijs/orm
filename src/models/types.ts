import type { MultipleObjectsReturned, ObjectDoesNotExist } from '@ghuri/core'
import type { Field } from '../fields/base'
import type { QNode } from '../query/expressions'
import type { Dialect } from '../query/sql'
import type { BaseModel } from './base'
import type { Manager } from './manager'
import type { Options } from './options'

export type { BaseModel }

/**
 * Field map passed to `Model({...})`. The option type is deliberately not `any`: contextual typing would
 * otherwise infer `O = any` for `new IntegerField()` and break `null`/`primaryKey` inference.
 */
export type FieldMap = Record<string, Field<any, object>>

export interface IndexSpec {
  fields: string[]
  name?: string
  unique?: boolean
  /**
   * Rows the index covers (a partial index): a filter, `Q({ isActive: true })`, written as SQL for each database.
   * A string is used as raw SQL, as it is.
   */
  condition?: string | QNode
}

/**
 * `{ type: 'unique', fields, name, condition? }` (Django's `UniqueConstraint`; a `condition` makes it a partial
 * unique index) or `{ type: 'check', check, name }` (Django's `CheckConstraint`). `condition` and `check` are filters,
 * `Q({ isDefault: true })`, compiled for each database; strings are raw SQL, used as they are.
 */
export type ConstraintSpec =
  | { type: 'unique'; fields: string[]; name: string; condition?: string | QNode }
  | { type: 'check'; check: string | QNode; name: string }

export interface ModelMeta {
  abstract?: boolean
  appLabel?: string
  dbTable?: string
  ordering?: string[]
  verboseName?: string
  verboseNamePlural?: string
  uniqueTogether?: string[] | string[][]
  indexes?: IndexSpec[]
  constraints?: ConstraintSpec[]
  permissions?: Array<[string, string]>
  defaultPermissions?: string[]
  getLatestBy?: string | string[]
  /** Model is managed by migrations (default true). */
  managed?: boolean
  /** Name of the default manager attribute (default: first manager, normally `objects`). */
  defaultManagerName?: string
  /**
   * Name of the setting that can replace this model (Django's `swappable`), e.g. `'AUTH_USER_MODEL'`; a dotted
   * path reads a nested setting (`'AGENTS.CONVERSATION_MODEL'`). When the setting names another model, this one
   * is "swapped": it is not registered, gets no table, and its managers throw.
   */
  swappable?: string
  /** Internal: set for auto-created M2M through models. */
  autoCreated?: boolean
  [key: string]: unknown
}

export interface ModelState {
  adding: boolean
  db: string | undefined
  /** Cached related objects (FK forward, reverse one-to-one). */
  fieldsCache: Map<string, unknown>
  /** Prefetched reverse/M2M results keyed by accessor name. */
  prefetched: Map<string, BaseModel[]>
  /** Fields not loaded because of only()/defer(). */
  deferred: Set<string>
  /** Annotation names set on this instance. */
  annotations: Set<string>
  /** How a missing related object is loaded (`QuerySet.fetchMode()`); unset means `FETCH_ONE`. */
  fetchMode?: import('../query/fetch-modes').FetchMode
  /** Instances from the same query, for `FETCH_PEERS`. */
  peers?: import('../query/fetch-modes').PeerGroup
}

/** Static side of every model class. */
export interface ModelClass<T extends BaseModel = BaseModel> {
  new (data?: any): T
  readonly prototype: T
  readonly name: string
  readonly _meta: Options
  objects: Manager<T>
  readonly _defaultManager: Manager<T>
  readonly _baseManager: Manager<T>
  fields: FieldMap
  Meta?: ModelMeta
  DoesNotExist: new (message?: string) => ObjectDoesNotExist
  MultipleObjectsReturned: new (message?: string) => MultipleObjectsReturned
  table(dialect?: Dialect): any
  fromRow(row: Record<string, unknown>, dialect?: Dialect): T
}
