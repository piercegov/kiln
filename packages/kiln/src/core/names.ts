import { $internal, $relation, type Trait } from 'koota'

/**
 * Kiln names things after their export: `export const Movement = system(...)` is "Movement".
 * The names transform (kiln-ecs/vite, kiln-ecs/preload) appends `__kiln_name(Movement, "Movement")`
 * to each module; `.named()` or a `name` option override it.
 */
const names = new WeakMap<object, string>()
const traitsByName = new Map<string, Trait>()
const objectsByName = new Map<string, object>()

export function setName(obj: unknown, name: string, override = false): void {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return
  if (!override && names.has(obj)) return
  names.set(obj, name)
  objectsByName.set(name, obj)
  if (isTrait(obj) || (obj as any)[$relation] === true) traitsByName.set(name, obj as Trait)
}

export function nameOf(obj: unknown, fallback = 'anonymous'): string {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return fallback
  return names.get(obj) ?? fallback
}

export function hasName(obj: object): boolean {
  return names.has(obj)
}

/** Looks up a named trait or relation, for restoring snapshots. */
export function traitByName(name: string): Trait | undefined {
  return traitsByName.get(name)
}

/** Looks up any named Kiln object (resource, event, prefab, system) by name. */
export function objectByName(name: string): object | undefined {
  return objectsByName.get(name)
}

export function namedTraits(): ReadonlyMap<string, Trait> {
  return traitsByName
}

export function isTrait(x: unknown): x is Trait {
  return typeof x === 'function' && 'schema' in x && (x as any)[$internal] !== undefined && !('relation' in x)
}

/** Name of a Koota trait, falling back to its numeric id. */
export function traitName(t: Trait): string {
  return names.get(t) ?? `Trait#${t.id}`
}

;(globalThis as any).__kiln_name = (obj: unknown, name: string) => setName(obj, name)
;(globalThis as any).__kiln_named = <T>(name: string, obj: T): T => {
  setName(obj, name)
  return obj
}
