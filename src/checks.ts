import { type CheckMessage, checks } from '@ghuri/core'
import { CompositePrimaryKey } from './fields/composite'
import { compositeRelationMessage, ForeignKey, ManyToManyField } from './fields/related'
import { modelRegistry } from './models/registry'
import type { ModelClass } from './models/types'

/**
 * Model system checks for composite primary keys (Django's `models.E042` and `fields.E347`):
 *
 * - every member of a `CompositePrimaryKey` must be a local, concrete, non-null field, listed once
 *   (and not an AutoField, which needs `primaryKey: true`: `fields.E100`);
 * - `ForeignKey`, `OneToOneField` and `ManyToManyField` can't point at a model with a composite primary key.
 */
export function checkCompositePrimaryKeys(models: Iterable<ModelClass>): CheckMessage[] {
  const out: CheckMessage[] = []
  for (const model of models) {
    const meta = model._meta
    if (meta.abstract || meta.swapped) continue
    const pk = meta.pk
    if (pk instanceof CompositePrimaryKey) {
      const seen = new Map<string, string[]>()
      for (const name of pk.fieldNames) {
        const field = meta.getForwardField(name)
        let hint: string | undefined
        if (!field || field === pk) hint = `'${name}' is not a valid field.`
        else if (!field.concrete || !field.column) hint = `'${name}' field has no column.`
        else if (field.null) hint = `'${name}' field may not set 'null: true'.`
        else if (!meta.localFields.includes(field)) hint = `'${name}' field is not a local field.`
        else {
          if (field.isAutoField)
            out.push(checks.error('AutoFields must set primaryKey: true.', { obj: field, id: 'fields.E100' }))
          seen.set(field.column, [...(seen.get(field.column) ?? []), name])
        }
        if (hint)
          out.push(
            checks.error(`'${name}' cannot be included in the composite primary key.`, {
              hint,
              obj: model,
              id: 'models.E042',
            }),
          )
      }
      for (const names of seen.values()) {
        if (names.length < 2) continue
        const [first, ...rest] = names
        const dupes = rest.map((n) => `'${n}'`).join(', ')
        out.push(
          checks.error(`${dupes} cannot be included in the composite primary key.`, {
            hint: `${dupes} and '${first}' are the same fields.`,
            obj: model,
            id: 'models.E042',
          }),
        )
      }
    }
    // Auto-created M2M through models are reported through their ManyToManyField.
    if (meta.autoCreated) continue
    for (const field of [...meta.localFields, ...meta.localManyToMany]) {
      if (!(field instanceof ForeignKey) && !(field instanceof ManyToManyField)) continue
      let target: ModelClass
      try {
        target = field.relatedModel
      } catch {
        continue // unresolved targets are reported elsewhere
      }
      if (!target._meta.isCompositePk) continue
      if (field instanceof ForeignKey && field.toField && field.toField !== 'pk') continue
      out.push(
        checks.error(compositeRelationMessage(target._meta.objectName), { obj: field, id: 'fields.E347' }),
      )
    }
  }
  return out
}

/** The registered check: every model in the global registry. */
export function checkModels(): CheckMessage[] {
  return checkCompositePrimaryKeys(modelRegistry.all)
}

checks.register(checkModels, { tags: ['models'] })
