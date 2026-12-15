import type { BaseModel } from '../models/types'
import { globalSingleton } from '../utils'

/**
 * How a model instance loads a related object that is not cached yet (Django 6.1's fetch modes): `FETCH_ONE` (one
 * query for this instance, the default), `FETCH_PEERS` (one query for this instance and every instance from the same
 * query) or `FETCH_RAISE` (refuse with `FieldFetchBlocked`). Set with `QuerySet.fetchMode()`.
 */
export class FetchMode {
  constructor(readonly name: 'FETCH_ONE' | 'FETCH_PEERS' | 'FETCH_RAISE') {}
  toString(): string {
    return this.name
  }
}

const MODES = globalSingleton('ghuri.orm.fetchModes', () => ({
  FETCH_ONE: new FetchMode('FETCH_ONE'),
  FETCH_PEERS: new FetchMode('FETCH_PEERS'),
  FETCH_RAISE: new FetchMode('FETCH_RAISE'),
}))

/** Fetch a missing related object for this instance alone (the default). */
export const FETCH_ONE: FetchMode = MODES.FETCH_ONE
/** Fetch a missing related object for this instance and its peers (instances from the same query) in one query. */
export const FETCH_PEERS: FetchMode = MODES.FETCH_PEERS
/** Refuse to fetch a missing related object: awaiting it rejects with `FieldFetchBlocked`. */
export const FETCH_RAISE: FetchMode = MODES.FETCH_RAISE

/**
 * Instances that came from one query evaluation, held weakly so a discarded instance can be collected. `inflight`
 * shares one peer query between concurrent reads of the same relation (`Promise.all(posts.map((p) => p.author))`).
 */
export class PeerGroup {
  private readonly refs: WeakRef<BaseModel>[]
  readonly inflight = new Map<string, Promise<void>>()

  constructor(objs: BaseModel[]) {
    this.refs = objs.map((o) => new WeakRef(o))
  }

  /** The peers still alive. */
  live(): BaseModel[] {
    const out: BaseModel[] = []
    for (const r of this.refs) {
      const o = r.deref()
      if (o) out.push(o)
    }
    return out
  }
}

/** `qs` with `obj`'s fetch mode, so a related object fetched for `obj` behaves like it (Django copies the mode). */
export function withMode<Q extends { fetchMode(mode: FetchMode): unknown }>(qs: Q, obj: BaseModel): Q {
  const mode = obj._state.fetchMode
  return (mode ? qs.fetchMode(mode) : qs) as Q
}

/** The model-instance part of a compiled query: its related (`selectRelated`) instances by field name. */
interface PlanLike {
  related: Array<{ name: string; plan: PlanLike }>
}

/**
 * Give `objs` (one query's results) `mode`, and for `FETCH_PEERS` make them peers. Instances loaded by
 * `selectRelated` get the mode too, and those at the same path are peers of each other.
 */
export function applyFetchMode(objs: BaseModel[], mode: FetchMode, plan?: PlanLike): void {
  if (!objs.length) return
  const group = mode === FETCH_PEERS && objs.length > 1 ? new PeerGroup(objs) : undefined
  for (const o of objs) {
    o._state.fetchMode = mode
    o._state.peers = group
  }
  for (const rel of plan?.related ?? []) {
    const children = new Set<BaseModel>()
    for (const o of objs) {
      const child = o._state.fieldsCache.get(rel.name) as BaseModel | null | undefined
      if (child) children.add(child)
    }
    applyFetchMode([...children], mode, rel.plan)
  }
}

/**
 * Run `load` once for the live peers that `needs` the relation `key`, sharing the query with concurrent callers.
 * Callers read the result from the instances' caches afterwards.
 */
export async function fetchForPeers(
  group: PeerGroup,
  key: string,
  needs: (o: BaseModel) => boolean,
  load: (objs: BaseModel[]) => Promise<void>,
): Promise<void> {
  let pending = group.inflight.get(key)
  if (!pending) {
    const objs = group.live().filter(needs)
    pending = (objs.length ? load(objs) : Promise.resolve()).finally(() => group.inflight.delete(key))
    group.inflight.set(key, pending)
  }
  await pending
}
