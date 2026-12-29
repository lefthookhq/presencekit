import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
// Type-only: `node:sqlite` is loaded inside `init()`, because importing it emits Node's
// `ExperimentalWarning` — which used to appear on every CLI run and every kernel import,
// even for commands and hosts that never touch a sqlite store.
import type { DatabaseSync } from 'node:sqlite';
import type {
  HealthScore,
  Listing,
  ListingEvent,
  ListingFilter,
  Observation,
  Store,
} from '../core/types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS listings (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS observations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  listing_id TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS observations_by_listing ON observations(listing_id, seq);
CREATE TABLE IF NOT EXISTS health_scores (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL,
  observation_id TEXT NOT NULL,
  axis TEXT NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS health_by_listing ON health_scores(listing_id, axis, seq);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  listing_id TEXT NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_listing ON events(listing_id, seq);
`;

/** SQLite adapter (uses Node's built-in `node:sqlite`, so no native build step). */
export class SqliteStore implements Store {
  readonly name = 'sqlite';
  private readonly file: string;
  private db: DatabaseSync | null = null;

  constructor(file: string) {
    this.file = file;
  }

  private get handle(): DatabaseSync {
    if (!this.db) throw new Error('SqliteStore.init() has not run');
    return this.db;
  }

  async init(): Promise<void> {
    if (this.file !== ':memory:') mkdirSync(dirname(this.file), { recursive: true });
    const { DatabaseSync } = await import('node:sqlite');
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  async putListing(listing: Listing): Promise<Listing> {
    this.handle
      .prepare(
        `INSERT INTO listings (id, url, owner_id, json) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET url = excluded.url, owner_id = excluded.owner_id, json = excluded.json`,
      )
      .run(listing.id, listing.url, listing.ownerId, JSON.stringify(listing));
    return structuredClone(listing);
  }

  async getListing(id: string): Promise<Listing | null> {
    const row = this.handle.prepare('SELECT json FROM listings WHERE id = ?').get(id) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as Listing) : null;
  }

  async findListingByUrl(url: string): Promise<Listing | null> {
    const row = this.handle.prepare('SELECT json FROM listings WHERE url = ?').get(url) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as Listing) : null;
  }

  async listListings(filter: ListingFilter = {}): Promise<Listing[]> {
    const conditions: string[] = [];
    const values: Array<string | number | null> = [];
    if (filter.ownerId) {
      conditions.push('owner_id = ?');
      values.push(filter.ownerId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.handle
      .prepare(`SELECT json FROM listings ${where} ORDER BY url ASC`)
      .all(...values) as Array<{ json: string }>;
    return rows
      .map((row) => JSON.parse(row.json) as Listing)
      .filter((listing) => (filter.status?.length ? filter.status.includes(listing.status) : true))
      .filter((listing) => (filter.type?.length ? filter.type.includes(listing.type) : true))
      .filter((listing) => (filter.tag ? listing.tags.includes(filter.tag) : true));
  }

  async appendObservation(observation: Observation): Promise<void> {
    this.handle
      .prepare('INSERT INTO observations (id, listing_id, fetched_at, json) VALUES (?, ?, ?, ?)')
      .run(observation.id, observation.listingId, observation.fetchedAt, JSON.stringify(observation));
  }

  private observationAt(listingId: string, offset: number): Observation | null {
    const row = this.handle
      .prepare('SELECT json FROM observations WHERE listing_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?')
      .get(listingId, offset) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as Observation) : null;
  }

  async latestObservation(listingId: string): Promise<Observation | null> {
    return this.observationAt(listingId, 0);
  }

  async previousObservation(listingId: string): Promise<Observation | null> {
    return this.observationAt(listingId, 1);
  }

  async listObservations(listingId: string, limit = 50): Promise<Observation[]> {
    const rows = this.handle
      .prepare('SELECT json FROM observations WHERE listing_id = ? ORDER BY seq DESC LIMIT ?')
      .all(listingId, limit) as Array<{ json: string }>;
    return rows.reverse().map((row) => JSON.parse(row.json) as Observation);
  }

  async appendHealthScores(scores: HealthScore[]): Promise<void> {
    const statement = this.handle.prepare(
      'INSERT INTO health_scores (listing_id, observation_id, axis, json) VALUES (?, ?, ?, ?)',
    );
    for (const score of scores) {
      statement.run(score.listingId, score.observationId, score.axis, JSON.stringify(score));
    }
  }

  async latestHealth(listingId: string): Promise<HealthScore[]> {
    const rows = this.handle
      .prepare(
        `SELECT json FROM health_scores h
         WHERE listing_id = ? AND seq = (
           SELECT MAX(seq) FROM health_scores x WHERE x.listing_id = h.listing_id AND x.axis = h.axis
         )`,
      )
      .all(listingId) as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(row.json) as HealthScore);
  }

  async listHealthScores(listingId: string, limit = 30): Promise<HealthScore[]> {
    const rows = this.handle
      .prepare('SELECT json FROM health_scores WHERE listing_id = ? ORDER BY seq DESC LIMIT ?')
      .all(listingId, limit) as Array<{ json: string }>;
    return rows.reverse().map((row) => JSON.parse(row.json) as HealthScore);
  }

  async appendEvent(event: ListingEvent): Promise<void> {
    this.handle
      .prepare('INSERT INTO events (id, listing_id, at, type, json) VALUES (?, ?, ?, ?, ?)')
      .run(event.id, event.listingId, event.at, event.type, JSON.stringify(event));
  }

  async listEvents(listingId: string, limit = 50): Promise<ListingEvent[]> {
    const rows = this.handle
      .prepare('SELECT json FROM events WHERE listing_id = ? ORDER BY seq DESC LIMIT ?')
      .all(listingId, limit) as Array<{ json: string }>;
    return rows.reverse().map((row) => JSON.parse(row.json) as ListingEvent);
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
}

export function createSqliteStore(file: string): SqliteStore {
  return new SqliteStore(file);
}
