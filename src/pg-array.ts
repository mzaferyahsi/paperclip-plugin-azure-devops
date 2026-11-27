// Array parameters for ctx.db. The host binds each parameter through drizzle sql`${value}`, which expands a JS array into a row
// ($2,$3,...). `status = ANY($3::text[])` then becomes `ANY(($2,$3)::text[])` and Postgres rejects it. So the plugin never passes a
// JS array: it passes one Postgres array-literal string (pgTextArray) and keeps `$n::text[]` in the SQL.
import type { Db } from './host.ts';

/** Postgres text[] literal. Every element is double-quoted, so commas, braces, spaces, NULL and the empty string stay literal. Empty array: {}. */
export function pgTextArray(values: readonly string[]): string {
  return `{${values.map((v) => {
    if (typeof v !== 'string') throw new TypeError('pgTextArray: every element must be a string');
    return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }).join(',')}}`;
}

/**
 * Wraps a ctx.db so that query and execute refuse any JS array among their parameters. Every other member passes through unchanged.
 * A Proxy keeps `namespace` and any other host property intact.
 */
export function noArrayParams<D extends Db>(db: D): D {
  const refuse = (params?: unknown[]): void => {
    params?.forEach((p, i) => { if (Array.isArray(p)) throw new Error(`ctx.db: array parameter at $${i + 1}; use pgTextArray()`); });
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'query') return async (sql: string, params?: unknown[]) => { refuse(params); return target.query(sql, params); };
      if (prop === 'execute') return async (sql: string, params?: unknown[]) => { refuse(params); return target.execute(sql, params); };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
