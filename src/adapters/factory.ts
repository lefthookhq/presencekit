import { MemoryStore } from './store-memory.js';
import { FsStore } from './store-fs.js';
import { SqliteStore } from './store-sqlite.js';
import { PostgresStore, type PgClient } from './store-postgres.js';
import type { Store } from '../core/types.js';

/**
 * `memory` | `fs:<dir>` | `sqlite:<file>` | `postgres:<connection string>`
 *
 * Postgres needs a queryable client, because this package ships no driver: pass one via
 * `options.pg`, or let the factory import `pg` and build a pool from the connection string
 * in the spec. The driver is only imported when a `postgres:` spec is actually used.
 */
export interface StoreSpecOptions {
  pg?: PgClient;
}

/** A spec that names a store the environment cannot open. A configuration error, not a runtime fault. */
export class StoreSpecError extends Error {
  readonly spec: string;
  constructor(spec: string, detail: string, cause?: unknown) {
    super(detail);
    this.name = 'StoreSpecError';
    this.spec = spec;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

interface PgModule {
  Pool?: new (config: { connectionString: string }) => PgClient;
  default?: { Pool?: new (config: { connectionString: string }) => PgClient };
}

export async function createStoreFromSpec(spec: string, options: StoreSpecOptions = {}): Promise<Store> {
  const trimmed = spec.trim();
  if (trimmed === '') {
    throw new StoreSpecError(spec, 'store spec is empty: use memory, fs:<dir>, sqlite:<file> or postgres:<connection string>');
  }
  if (trimmed === 'memory') return new MemoryStore();
  if (trimmed.startsWith('fs:')) return new FsStore(trimmed.slice(3));
  if (trimmed.startsWith('sqlite:')) return new SqliteStore(trimmed.slice(7));
  if (isPostgresSpec(trimmed)) {
    if (options.pg) return new PostgresStore(options.pg);
    const connectionString = postgresConnectionString(trimmed);
    if (connectionString === '') {
      throw new StoreSpecError(
        spec,
        'postgres store spec has no connection string: write postgres:<connection string>, or pass a client with { pg }',
      );
    }
    // The pool is ours: closing the store closes it (see PostgresStore's ownsClient option).
    return new PostgresStore(await openPool(trimmed, connectionString), { ownsClient: true });
  }
  // A bare path is treated as a filesystem directory: the friendliest default.
  return new FsStore(trimmed);
}

function isPostgresSpec(spec: string): boolean {
  return spec === 'postgres' || spec === 'postgresql' || spec.startsWith('postgres:') || spec.startsWith('postgresql:');
}

/**
 * `postgres://user@host/db` is a connection string whose scheme is the spec itself, so it is passed
 * whole; `postgres:key=value` is the spec prefix plus a connection string, so the prefix is dropped.
 */
function postgresConnectionString(spec: string): string {
  if (spec.startsWith('postgres://') || spec.startsWith('postgresql://')) return spec;
  const colon = spec.indexOf(':');
  return colon === -1 ? '' : spec.slice(colon + 1).replace(/^\/\//, '');
}

async function openPool(spec: string, connectionString: string): Promise<PgClient> {
  let pgModule: PgModule;
  try {
    // A runtime spec, so the kernel keeps zero dependencies: nothing is imported unless asked for.
    const moduleName = 'pg';
    pgModule = (await import(moduleName)) as unknown as PgModule;
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    // Never echo the spec: a connection string carries a password.
    throw new StoreSpecError(
      spec,
      `the postgres store spec cannot open a pool: the \`pg\` package does not resolve from presencekit (${detail}). ` +
        'Install it (pnpm add pg) so the kernel can open a pool from the spec, or pass a client with ' +
        "createStoreFromSpec('postgres:<connection string>', { pg: pool }) / createPostgresStore({ query }).",
      cause,
    );
  }
  const Pool = pgModule.Pool ?? pgModule.default?.Pool;
  if (!Pool) {
    throw new StoreSpecError(
      spec,
      'the installed `pg` package has no Pool export, so the postgres store spec cannot open a pool: ' +
        'pass a client with createStoreFromSpec(spec, { pg: pool }) instead',
    );
  }
  return new Pool({ connectionString });
}
