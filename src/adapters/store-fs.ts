import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  HealthScore,
  Listing,
  ListingEvent,
  ListingFilter,
  Observation,
  Store,
} from '../core/types.js';

/**
 * A file in the store that cannot be read as the store wrote it.
 *
 * The layout is human-readable on purpose, so people open these files — and a crash always ends a
 * JSONL append mid-line. A stack trace names neither the file nor the remedy, and guessing (an empty
 * store, a dropped listing) is worse than refusing: this error is one sentence naming the file, what
 * is wrong with it, and that nothing was written.
 */
export class StoreReadError extends Error {
  readonly file: string;

  constructor(label: string, file: string, detail: string, cause?: unknown) {
    super(
      `${label}: ${file} ${detail}. presencekit wrote nothing — repair the file or restore it from a backup, then retry.`,
    );
    this.name = 'StoreReadError';
    this.file = file;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** Something the store repaired while reading. Never silent: the default is one line on stderr. */
export interface StoreNotice {
  kind: 'recovered';
  file: string;
  droppedLines: number;
  message: string;
}

export interface FsStoreOptions {
  /** Where a repair is reported. Defaults to one line on stderr — dropped data is never silent. */
  onNotice?: (notice: StoreNotice) => void;
}

function stderrNotice(notice: StoreNotice): void {
  process.stderr.write(`presencekit: ${notice.message}\n`);
}

/**
 * `JSON.parse`'s own sentence, with the position turned into a line and column. Node's message
 * already carries them for a multi-line document; a single line has only a byte offset, which is
 * computed against the text that was read.
 */
function parseProblem(cause: unknown, raw?: string): string {
  let message = cause instanceof Error ? cause.message : String(cause);
  // Node words the same fault three ways; the reason is the part before the position talk.
  message = message.replace(/^JSON\.parse: /, '');
  const truncated = /Unexpected end of JSON input/.test(message);
  const reason = message
    .replace(/\s+in JSON at position[\s\S]*$/, '')
    .replace(/\s+is not valid JSON\.?$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const position = /at position (\d+)(?: \(line (\d+) column (\d+)\))?/.exec(message);
  if (!position) {
    const sentence = truncated ? 'the text ends mid-value (it was truncated)' : reason;
    return sentence.length > 160 ? `${sentence.slice(0, 157)}…` : sentence;
  }
  const offset = Number(position[1]);
  let line = position[2] ? Number(position[2]) : 0;
  let column = position[3] ? Number(position[3]) : 0;
  if ((!line || !column) && raw !== undefined) {
    const before = raw.slice(0, offset);
    line = before.split('\n').length;
    column = offset - before.lastIndexOf('\n');
  }
  return line && column ? `${reason} (line ${line}, column ${column})` : `${reason} (at position ${offset})`;
}

/** `null`, `[]` and `"x"` parse as JSON and are not a store; say which one arrived. */
function describeJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a JSON array';
  return `a JSON ${typeof value}`;
}

/**
 * Filesystem adapter: the default. Layout is human-readable on purpose.
 *
 *   <dir>/listings.json                  one map, replaced atomically
 *   <dir>/observations/<listing>.jsonl    append-only, immutable
 *   <dir>/health/<listing>.jsonl          append-only, three rows per check
 *   <dir>/events/<listing>.jsonl          append-only
 *
 * One process, one writer at a time; writes inside a process are serialized.
 */
export class FsStore implements Store {
  readonly name = 'fs';
  private readonly root: string;
  private readonly label: string;
  private readonly onNotice: (notice: StoreNotice) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private listings: Map<string, Listing> | null = null;

  constructor(root: string, options: FsStoreOptions = {}) {
    this.root = root;
    this.label = `store fs:${root}`;
    this.onNotice = options.onNotice ?? stderrNotice;
  }

  private readError(file: string, detail: string, cause?: unknown): StoreReadError {
    return new StoreReadError(this.label, file, detail, cause);
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async init(): Promise<void> {
    await mkdir(join(this.root, 'observations'), { recursive: true });
    await mkdir(join(this.root, 'health'), { recursive: true });
    await mkdir(join(this.root, 'events'), { recursive: true });
    await this.load();
  }

  private async load(): Promise<Map<string, Listing>> {
    if (this.listings) return this.listings;
    const name = 'listings.json';
    let raw: string;
    try {
      raw = await readFile(join(this.root, name), 'utf8');
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
        this.listings = new Map();
        return this.listings;
      }
      const code = (cause as NodeJS.ErrnoException).code ?? 'unreadable';
      const message = cause instanceof Error ? cause.message : String(cause);
      throw this.readError(name, `cannot be read (${code}: ${message})`, cause);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw this.readError(name, `is not valid JSON — ${parseProblem(cause, raw)}`, cause);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw this.readError(name, `holds ${describeJson(parsed)}, not a map of listings keyed by id`);
    }
    const entries = Object.entries(parsed as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw this.readError(name, `entry ${JSON.stringify(key)} is not a listing object — fix it, or remove the entry`);
      }
      const listing = value as Record<string, unknown>;
      if (typeof listing.id !== 'string' || typeof listing.url !== 'string') {
        throw this.readError(name, `entry ${JSON.stringify(key)} has no string id and url, so it is not a listing`);
      }
      if (listing.id !== key) {
        throw this.readError(
          name,
          `entry ${JSON.stringify(key)} holds id ${JSON.stringify(listing.id)} — the map is keyed by listing id, so one of the two is wrong`,
        );
      }
    }
    this.listings = new Map(entries as Array<[string, Listing]>);
    return this.listings;
  }

  private async flushListings(): Promise<void> {
    const listings = await this.load();
    const target = join(this.root, 'listings.json');
    const tmp = `${target}.${process.pid}.tmp`;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(tmp, `${JSON.stringify(Object.fromEntries(listings), null, 2)}\n`, 'utf8');
    await rename(tmp, target);
  }

  async putListing(listing: Listing): Promise<Listing> {
    return this.serialize(async () => {
      const listings = await this.load();
      listings.set(listing.id, structuredClone(listing));
      await this.flushListings();
      return structuredClone(listing);
    });
  }

  async getListing(id: string): Promise<Listing | null> {
    const listings = await this.load();
    const found = listings.get(id);
    return found ? structuredClone(found) : null;
  }

  async findListingByUrl(url: string): Promise<Listing | null> {
    const listings = await this.load();
    for (const listing of listings.values()) if (listing.url === url) return structuredClone(listing);
    return null;
  }

  async listListings(filter: ListingFilter = {}): Promise<Listing[]> {
    const listings = await this.load();
    return [...listings.values()]
      .filter((listing) => (filter.ownerId ? listing.ownerId === filter.ownerId : true))
      .filter((listing) => (filter.status?.length ? filter.status.includes(listing.status) : true))
      .filter((listing) => (filter.type?.length ? filter.type.includes(listing.type) : true))
      .filter((listing) => (filter.tag ? listing.tags.includes(filter.tag) : true))
      .sort((a, b) => a.url.localeCompare(b.url))
      .map((listing) => structuredClone(listing));
  }

  private pathFor(kind: 'observations' | 'health' | 'events', listingId: string): string {
    return join(this.root, kind, `${listingId}.jsonl`);
  }

  private async appendLine(kind: 'observations' | 'health' | 'events', listingId: string, value: unknown): Promise<void> {
    await this.serialize(async () => {
      const file = this.pathFor(kind, listingId);
      await mkdir(dirname(file), { recursive: true });
      await appendFile(file, `${JSON.stringify(value)}\n`, 'utf8');
    });
  }

  private async readLines<T>(kind: 'observations' | 'health' | 'events', listingId: string): Promise<T[]> {
    const name = `${kind}/${listingId}.jsonl`;
    let raw: string;
    try {
      raw = await readFile(this.pathFor(kind, listingId), 'utf8');
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return [];
      const code = (cause as NodeJS.ErrnoException).code ?? 'unreadable';
      const message = cause instanceof Error ? cause.message : String(cause);
      throw this.readError(name, `cannot be read (${code}: ${message})`, cause);
    }
    // A record is `JSON + "\n"`. A crash inside `appendFile` therefore leaves a last line with no
    // terminator — a write that never became a record — and that one line is dropped and reported.
    // A line that failed *with* its newline was written and damaged since: that is a refusal.
    const terminated = raw.endsWith('\n');
    const lines = raw.split('\n');
    if (terminated) lines.pop();
    const rows: T[] = [];
    const kept: string[] = [];
    let fragment = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] as string;
      if (line.trim().length === 0) continue;
      try {
        rows.push(JSON.parse(line) as T);
      } catch (cause) {
        if (index === lines.length - 1 && !terminated) {
          fragment = true;
          break;
        }
        throw this.readError(name, `line ${index + 1} is not valid JSON — ${parseProblem(cause, line)}`, cause);
      }
      kept.push(line);
    }
    // An unterminated last line that *does* parse is a hand edit or an older file — but the next
    // append would run straight into it, so it is repaired too.
    if (!terminated && raw.length > 0) await this.repairTail(kind, listingId, name, kept, fragment ? 1 : 0);
    return rows;
  }

  /** Rewrite the file without its unfinished trailing line, atomically, and say that it happened. */
  private async repairTail(
    kind: 'observations' | 'health' | 'events',
    listingId: string,
    name: string,
    kept: string[],
    droppedLines: number,
  ): Promise<void> {
    const message = droppedLines
      ? `${this.label}: dropped 1 unfinished trailing line in ${name} ` +
        '(a write that did not complete, so it was never a record); the file was repaired.'
      : `${this.label}: added the missing newline at the end of ${name} ` +
        '(its last record was complete but unterminated, and the next append would have run into it); the file was repaired.';
    await this.serialize(async () => {
      const file = this.pathFor(kind, listingId);
      const tmp = `${file}.${process.pid}.repair`;
      await writeFile(tmp, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
      await rename(tmp, file);
    });
    this.onNotice({ kind: 'recovered', file: name, droppedLines, message });
  }

  async appendObservation(observation: Observation): Promise<void> {
    await this.appendLine('observations', observation.listingId, observation);
  }

  async latestObservation(listingId: string): Promise<Observation | null> {
    const rows = await this.readLines<Observation>('observations', listingId);
    return rows.length ? (rows[rows.length - 1] as Observation) : null;
  }

  async previousObservation(listingId: string): Promise<Observation | null> {
    const rows = await this.readLines<Observation>('observations', listingId);
    return rows.length >= 2 ? (rows[rows.length - 2] as Observation) : null;
  }

  async listObservations(listingId: string, limit = 50): Promise<Observation[]> {
    const rows = await this.readLines<Observation>('observations', listingId);
    return rows.slice(-limit);
  }

  async appendHealthScores(scores: HealthScore[]): Promise<void> {
    for (const score of scores) await this.appendLine('health', score.listingId, score);
  }

  async latestHealth(listingId: string): Promise<HealthScore[]> {
    const rows = await this.readLines<HealthScore>('health', listingId);
    const latest = new Map<string, HealthScore>();
    for (const row of rows) latest.set(row.axis, row);
    return [...latest.values()];
  }

  async listHealthScores(listingId: string, limit = 30): Promise<HealthScore[]> {
    const rows = await this.readLines<HealthScore>('health', listingId);
    return rows.slice(-limit);
  }

  async appendEvent(event: ListingEvent): Promise<void> {
    await this.appendLine('events', event.listingId, event);
  }

  async listEvents(listingId: string, limit = 50): Promise<ListingEvent[]> {
    const rows = await this.readLines<ListingEvent>('events', listingId);
    return rows.slice(-limit);
  }

  async close(): Promise<void> {
    await this.queue;
  }
}

export function createFsStore(root: string, options: FsStoreOptions = {}): FsStore {
  return new FsStore(root, options);
}
