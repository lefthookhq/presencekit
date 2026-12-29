import type {
  HealthScore,
  Listing,
  ListingEvent,
  ListingFilter,
  Observation,
  Store,
} from '../core/types.js';

/**
 * Anything that can run a parameterized query. That is all this adapter needs,
 * so it works with `pg.Pool`, `pg.Client`, a serverless driver, or a test double
 * — and it keeps the package dependency-free.
 *
 *   import pg from 'pg';
 *   const store = createPostgresStore({ query: (text, values) => pg.query(text, values) });
 */
export interface PgClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  /** A pool can be closed. A bare client often cannot; nothing here requires it. */
  end?(): Promise<void>;
}

export const POSTGRES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS presence_listings (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  doc JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS presence_listings_owner ON presence_listings(owner_id);
CREATE TABLE IF NOT EXISTS presence_observations (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  listing_id TEXT NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL,
  doc JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS presence_observations_by_listing ON presence_observations(listing_id, seq DESC);
CREATE TABLE IF NOT EXISTS presence_health_scores (
  seq BIGSERIAL PRIMARY KEY,
  listing_id TEXT NOT NULL,
  observation_id TEXT NOT NULL,
  axis TEXT NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL,
  doc JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS presence_health_by_listing ON presence_health_scores(listing_id, axis, seq DESC);
CREATE TABLE IF NOT EXISTS presence_events (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL,
  listing_id TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  type TEXT NOT NULL,
  doc JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS presence_events_by_listing ON presence_events(listing_id, seq DESC);
`;

function asDoc<T>(value: unknown): T {
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

export interface PostgresStoreOptions {
  /**
   * True when the store built the client itself (a spec with a connection string). Then `close()`
   * ends it, so a process that opened a pool does not leave sockets behind. A client the host
   * passed in is never closed by the store — the host owns its lifetime.
   */
  ownsClient?: boolean;
}

/** Postgres adapter. One writer at a time is still the caller's contract. */
export class PostgresStore implements Store {
  readonly name = 'postgres';
  private readonly client: PgClient;
  private readonly ownsClient: boolean;

  constructor(client: PgClient, options: PostgresStoreOptions = {}) {
    this.client = client;
    this.ownsClient = options.ownsClient === true;
  }

  async init(): Promise<void> {
    await this.client.query(POSTGRES_SCHEMA_SQL);
  }

  async putListing(listing: Listing): Promise<Listing> {
    await this.client.query(
      `INSERT INTO presence_listings (id, url, owner_id, doc) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, owner_id = EXCLUDED.owner_id, doc = EXCLUDED.doc`,
      [listing.id, listing.url, listing.ownerId, JSON.stringify(listing)],
    );
    return structuredClone(listing);
  }

  async getListing(id: string): Promise<Listing | null> {
    const { rows } = await this.client.query('SELECT doc FROM presence_listings WHERE id = $1', [id]);
    const row = rows[0];
    return row ? asDoc<Listing>(row.doc) : null;
  }

  async findListingByUrl(url: string): Promise<Listing | null> {
    const { rows } = await this.client.query('SELECT doc FROM presence_listings WHERE url = $1', [url]);
    const row = rows[0];
    return row ? asDoc<Listing>(row.doc) : null;
  }

  async listListings(filter: ListingFilter = {}): Promise<Listing[]> {
    const values: unknown[] = [];
    let where = '';
    if (filter.ownerId) {
      values.push(filter.ownerId);
      where = `WHERE owner_id = $${values.length}`;
    }
    const { rows } = await this.client.query(
      `SELECT doc FROM presence_listings ${where} ORDER BY url ASC`,
      values,
    );
    return rows
      .map((row) => asDoc<Listing>(row.doc))
      .filter((listing) => (filter.status?.length ? filter.status.includes(listing.status) : true))
      .filter((listing) => (filter.type?.length ? filter.type.includes(listing.type) : true))
      .filter((listing) => (filter.tag ? listing.tags.includes(filter.tag) : true));
  }

  async appendObservation(observation: Observation): Promise<void> {
    await this.client.query(
      'INSERT INTO presence_observations (id, listing_id, fetched_at, doc) VALUES ($1, $2, $3, $4)',
      [observation.id, observation.listingId, observation.fetchedAt, JSON.stringify(observation)],
    );
  }

  private async observationAt(listingId: string, offset: number): Promise<Observation | null> {
    const { rows } = await this.client.query(
      'SELECT doc FROM presence_observations WHERE listing_id = $1 ORDER BY seq DESC LIMIT 1 OFFSET $2',
      [listingId, offset],
    );
    const row = rows[0];
    return row ? asDoc<Observation>(row.doc) : null;
  }

  async latestObservation(listingId: string): Promise<Observation | null> {
    return this.observationAt(listingId, 0);
  }

  async previousObservation(listingId: string): Promise<Observation | null> {
    return this.observationAt(listingId, 1);
  }

  async listObservations(listingId: string, limit = 50): Promise<Observation[]> {
    const { rows } = await this.client.query(
      'SELECT doc FROM presence_observations WHERE listing_id = $1 ORDER BY seq DESC LIMIT $2',
      [listingId, limit],
    );
    return rows.reverse().map((row) => asDoc<Observation>(row.doc));
  }

  async appendHealthScores(scores: HealthScore[]): Promise<void> {
    for (const score of scores) {
      await this.client.query(
        `INSERT INTO presence_health_scores (listing_id, observation_id, axis, computed_at, doc)
         VALUES ($1, $2, $3, $4, $5)`,
        [score.listingId, score.observationId, score.axis, score.computedAt, JSON.stringify(score)],
      );
    }
  }

  async latestHealth(listingId: string): Promise<HealthScore[]> {
    const { rows } = await this.client.query(
      `SELECT DISTINCT ON (axis) doc FROM presence_health_scores
       WHERE listing_id = $1 ORDER BY axis, seq DESC`,
      [listingId],
    );
    return rows.map((row) => asDoc<HealthScore>(row.doc));
  }

  async listHealthScores(listingId: string, limit = 30): Promise<HealthScore[]> {
    const { rows } = await this.client.query(
      'SELECT doc FROM presence_health_scores WHERE listing_id = $1 ORDER BY seq DESC LIMIT $2',
      [listingId, limit],
    );
    return rows.reverse().map((row) => asDoc<HealthScore>(row.doc));
  }

  async appendEvent(event: ListingEvent): Promise<void> {
    await this.client.query(
      'INSERT INTO presence_events (id, listing_id, at, type, doc) VALUES ($1, $2, $3, $4, $5)',
      [event.id, event.listingId, event.at, event.type, JSON.stringify(event)],
    );
  }

  async listEvents(listingId: string, limit = 50): Promise<ListingEvent[]> {
    const { rows } = await this.client.query(
      'SELECT doc FROM presence_events WHERE listing_id = $1 ORDER BY seq DESC LIMIT $2',
      [listingId, limit],
    );
    return rows.reverse().map((row) => asDoc<ListingEvent>(row.doc));
  }

  async close(): Promise<void> {
    if (this.ownsClient && this.client.end) await this.client.end();
  }
}

export function createPostgresStore(client: PgClient): PostgresStore {
  return new PostgresStore(client);
}

/**
 * A `postgres.js` / Supabase-Deno client, narrowed to the one method this adapter needs.
 *
 * Those drivers are called as a tagged template (`sql\`select 1\``) and run parameterized SQL via
 * `.unsafe(text, params)`, returning the rows array directly — so they satisfy neither `query()` nor
 * `{ rows }`. A host that already owns its connection should keep owning it: wrapping the driver here
 * is a two-line adapter, and it is far better than handing the kernel a second connection string and
 * letting it open a second pool against the same database.
 *
 *   import postgres from 'postgres';               // Deno, Node, Supabase edge
 *   const sql = postgres(Deno.env.get('SUPABASE_DB_URL'), { prepare: false, max: 1 });
 *   const store = createPostgresStore(pgClientFromSql(sql));
 *
 * The store does not own the wrapped client: `close()` will not end a connection the host lent it.
 */
export interface SqlFunctionClient {
  /** postgres.js: `sql.unsafe(text, params)` → rows. */
  unsafe?(text: string, parameters?: unknown[]): Promise<Array<Record<string, unknown>>>;
}

export function pgClientFromSql(sql: SqlFunctionClient): PgClient {
  if (!sql || typeof sql.unsafe !== 'function') {
    throw new TypeError(
      'pgClientFromSql needs a client with .unsafe(text, params) — postgres.js exposes it; other drivers can pass { query } directly',
    );
  }
  return {
    async query(text: string, values?: unknown[]) {
      const rows = await sql.unsafe!(text, values ?? []);
      return { rows: Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [] };
    },
  };
}

