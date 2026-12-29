#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHttpFetcher } from '../adapters/fetch-http.js';
import { createHttpLinkChecker } from '../adapters/link-checker-http.js';
import { createHttpImageProbe } from '../adapters/image-probe-http.js';
import { startServer, REST_VERSION } from '../rest/server.js';
import { serveStdio, MCP_VERSION } from '../mcp/server.js';
import { StoreSpecError, createStoreFromSpec } from '../adapters/factory.js';
import { StoreReadError } from '../adapters/store-fs.js';
import { InvalidUrlError, isPinnableUrl, normalizeUrl } from '../core/extract.js';
import { PresenceEngine, diffRefusal, ListingDuplicateError, ListingOwnedError, type CheckResult, type ImportResult } from '../core/engine.js';
import { ALLOWED_TRANSITIONS, LISTING_STATUSES, isListingStatus } from '../core/status.js';
import { InvalidTypeError, isListingType, typeRefusal } from '../core/profiles.js';
import { FETCH_MODES, LINK_SCOPES, isFetchMode, isLinkScope } from '../core/types.js';
import type {
  DriftReport,
  FetchMode,
  HealthAxis,
  HealthScore,
  LinkScope,
  ListingStatus,
  ListingType,
  Store,
} from '../core/types.js';

/** Which keys in a `--from-file` object hold the URL. */
const URL_FILE_KEYS = ['url', 'programUrl', 'program_url', 'listing_url', 'website', 'href'] as const;

/**
 * A bad invocation: one sentence, exit 2, no stack.
 *
 * The rule for an unopenable store spec — "a configuration error is one line naming the
 * remedy" — applies to every usage error: a file that is not there, JSON that does not parse, a
 * listing that is not a URL. A stack trace buries the sentence and reads as a crash, not as advice.
 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const HELP = `presencekit — URL-first presence/listings kernel

Usage:
  presencekit import <url…> [--from-file <json>] [options]
  presencekit check [<id|url>…] [--all] [options]
  presencekit diff <id|url>
  presencekit list [--status s] [--type t] [--tag t]
  presencekit show <id|url>
  presencekit status <id|url> --to <status> [--actor <id>]
  presencekit serve [--port 8484] [--host 127.0.0.1] [--token <token>:<owner>…]
  presencekit mcp [--owner <id>] [--store <spec>]
  presencekit discovery
  presencekit <command> --help

Options:
  --store <spec>     memory | fs:<dir> | sqlite:<file> | postgres:<conn>
                     (default: $PRESENCEKIT_STORE or fs:.presencekit)
  --owner <id>       opaque owner id from your identity provider (default: $PRESENCEKIT_OWNER or local)
  --actor <id>       who this invocation is, recorded on the events it writes (default: cli:<owner>)
  --mode <mode>      own-listing | third-party (default: third-party)
  --type <type>      partner_directory | marketplace | review_site | industry_directory | app_store | other
  --tag <tag>        attach a label (repeatable)
  --name <name>      override the listing name
  --from-file <f>    JSON array of URLs or objects with url/programUrl/website;
                     one unpinnable entry refuses the file (nothing is imported)
  --json             machine-readable output
  --snapshot         store raw HTML with each observation
  --check-links <n>  resolve up to n outbound links per check (default 0: check not applicable)
  --check-images <n> measure up to n images per check for the logo spec (default 0: not measured)
  --link-scope <s>   same-host (default) or all
  --min-interval <ms>  politeness interval per host (default 1000)
  --dry-run          print what would be imported, fetch nothing

Import is URL-first: the pin is the system of record, discovery only suggests.
Politeness: one request per host per second; 429 and Retry-After are obeyed.
A flag whose value cannot be read (a non-number, an unknown --mode/--link-scope word, a port out of
range) is one line and exit 2 — before anything is fetched, written or bound.
serve --token reads <token>:<owner> (separator: the last : or =, so base64 padding survives); a spec
with no owner, an empty half, whitespace in the token, or one token naming two owners is one line
and exit 2, never a dropped credential. Tokens are exact matches, never object properties.`;

interface GlobalOptions {
  store: string;
  owner: string;
  mode: 'own-listing' | 'third-party';
  json: boolean;
  snapshot: boolean;
  actor: string | null;
  minInterval: number;
  dryRun: boolean;
  checkLinks: number;
  checkImages: number;
  linkScope: 'same-host' | 'all';
}

/**
 * A `--type` the CLI is given is a word from the kernel's vocabulary or a usage error. The kernel's
 * table decides (`isListingType`), so a new type added to `TYPE_PROFILES` needs no CLI change, and
 * a typo is answered instead of being cast into the engine and stored as a row graded by `other`.
 */
function readType(value: unknown): ListingType | undefined {
  if (value === undefined) return undefined;
  if (!isListingType(value)) throw new UsageError(typeRefusal(value));
  return value;
}

/** Same rule for `list --status`: the eight words the status machine knows, or a usage error. */
function readStatusFilter(value: unknown): ListingStatus | undefined {
  if (value === undefined) return undefined;
  if (!isListingStatus(value)) {
    throw new UsageError(`${JSON.stringify(value)} is not a listing status — use one of: ${LISTING_STATUSES.join(', ')}`);
  }
  return value;
}

/**
 * A flag that carries a number is a number, or a usage error — never `Number(value)`.
 *
 * `Number` answers `NaN` for a typo and the flag's owner then compares it: `--min-interval abc` made
 * the rate limiter's `gap > 0` false, so two imports that take 2 s with the default took 79 ms with
 * the typo, exit 0, nothing on stderr; `--check-links abc` made `linkBudget > 0` false, so a link
 * check the caller asked for was reported `ok: null, "link resolution is not enabled"`; `--port abc`
 * reached `server.listen(NaN)` and printed a `RangeError` stack. A whole-number-and-bounds read is the
 * same rule as for store specs and listing types: one sentence, exit 2, before
 * anything is fetched, written or bound.
 */
function readNumber(
  flag: string,
  value: unknown,
  bounds: { min: number; max?: number; integer?: boolean; unit?: string },
): number | undefined {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  const number = Number(text);
  const whole = bounds.integer ?? true;
  const unit = bounds.unit ? ` ${bounds.unit}` : '';
  if (text === '' || !Number.isFinite(number)) {
    throw new UsageError(`${flag}: ${JSON.stringify(value)} is not a number`);
  }
  if (whole && !Number.isInteger(number)) {
    throw new UsageError(`${flag} must be a whole number${unit ? ` of${unit}` : ''}, got ${JSON.stringify(value)}`);
  }
  if (number < bounds.min || (bounds.max !== undefined && number > bounds.max)) {
    const range = bounds.max === undefined ? `at least ${bounds.min}` : `between ${bounds.min} and ${bounds.max}`;
    throw new UsageError(`${flag} must be ${range}${unit}, got ${JSON.stringify(value)}`);
  }
  return number;
}

/**
 * A `--mode` is one of the two words the fetch policy knows, or a usage error.
 *
 * The old read was `values.mode === 'own-listing' ? 'own-listing' : 'third-party'`, so a typo
 * (`own_listing`, `ownListing`, `own`) fetched as a third-party surface with no word said — the safe
 * direction, and not what the caller asked for. The table is the policy's own (`FETCH_MODES`), so a
 * third mode added later needs no CLI change.
 */
function readMode(value: unknown): FetchMode | undefined {
  if (value === undefined) return undefined;
  if (!isFetchMode(value)) {
    throw new UsageError(`--mode ${JSON.stringify(value)} is not a fetch mode — use one of: ${FETCH_MODES.join(', ')}`);
  }
  return value;
}

/** Same rule for `--link-scope`: `same-host` or `all`, never "whatever the string was". */
function readLinkScope(value: unknown): LinkScope | undefined {
  if (value === undefined) return undefined;
  if (!isLinkScope(value)) {
    throw new UsageError(`--link-scope ${JSON.stringify(value)} is not a scope — use one of: ${LINK_SCOPES.join(', ')}`);
  }
  return value;
}

function readGlobals(values: Record<string, unknown>): GlobalOptions {
  return {
    store: (values.store as string) ?? process.env.PRESENCEKIT_STORE ?? 'fs:.presencekit',
    owner: (values.owner as string) ?? process.env.PRESENCEKIT_OWNER ?? 'local',
    mode: readMode(values.mode) ?? 'third-party',
    json: Boolean(values.json),
    snapshot: Boolean(values.snapshot),
    actor: (values.actor as string) ?? null,
    minInterval: readNumber('--min-interval', values['min-interval'], { min: 0, unit: 'ms' }) ?? 1000,
    dryRun: Boolean(values['dry-run']),
    checkLinks: readNumber('--check-links', values['check-links'], { min: 0, unit: 'links' }) ?? 0,
    checkImages: readNumber('--check-images', values['check-images'], { min: 0, unit: 'images' }) ?? 0,
    linkScope: readLinkScope(values['link-scope']) ?? 'same-host',
  };
}

/**
 * Who the CLI invocation is, for the events it writes: `--actor` when given, otherwise `cli:<owner>`.
 *
 * One rule, the one `status` already used. Import and check used to write `actor: null`, so
 * `show --json` next to a `status` that named itself read `[imported/null, checked/null,
 * status_changed/cli:alice]` — a reader could not tell "the local operator" from "nobody". The CLI
 * always knows who it is; an event it causes says so.
 */
function callerActor(globals: GlobalOptions): string {
  return globals.actor ?? `cli:${globals.owner}`;
}

async function openEngine(globals: GlobalOptions): Promise<{ engine: PresenceEngine; store: Store }> {
  const store = await createStoreFromSpec(globals.store);
  const fetcher = createHttpFetcher({ minIntervalMs: globals.minInterval });
  const engine = new PresenceEngine({
    store,
    fetcher,
    storeSnapshots: globals.snapshot,
    fetchMode: globals.mode,
    actor: globals.actor,
    ...(globals.checkLinks > 0
      ? { linkChecker: createHttpLinkChecker(fetcher), linkBudget: globals.checkLinks, linkScope: globals.linkScope }
      : {}),
    // Measuring an image is a real request: off unless asked for, and the asset row says
    // `ok: null` with the reason when it did not run.
    ...(globals.checkImages > 0
      ? { imageProbe: createHttpImageProbe(fetcher), imageBudget: globals.checkImages }
      : {}),
  });
  await engine.init();
  return { engine, store };
}

function healthCell(scores: HealthScore[], axis: HealthAxis): string {
  const score = scores.find((item) => item.axis === axis);
  if (!score) return `${axis}:unknown`;
  return `${axis}:${score.status}${score.score === null ? '' : `(${score.score})`}`;
}

function driftCell(report: DriftReport | null): string {
  if (!report) return 'drift:-';
  const { liveness, policy, material, cosmetic } = report.counts;
  const changed = liveness + policy + material + cosmetic;
  if (changed === 0) return 'drift:none';
  return `drift:L${liveness} P${policy} M${material} C${cosmetic}`;
}

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? '').length)),
  );
  const line = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd();
  return [line(headers), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)].join('\n');
}

async function readUrlFile(path: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    throw new UsageError(
      `--from-file ${path}: cannot read the file${code === 'ENOENT' ? ' (no such file)' : code ? ` (${code})` : ''}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new UsageError(`--from-file ${path}: not valid JSON (${cause instanceof Error ? cause.message : String(cause)})`);
  }
  if (!Array.isArray(parsed)) {
    throw new UsageError(
      `--from-file ${path}: expected a JSON array of URLs or objects, got ${describeJson(parsed)}`,
    );
  }
  const urls: string[] = [];
  const refused: string[] = [];
  parsed.forEach((entry, index) => {
    const where = `entry ${index + 1}`;
    const candidate = typeof entry === 'string' ? entry : null;
    if (candidate !== null) {
      if (isPinnableUrl(candidate)) urls.push(candidate.trim());
      else refused.push(`${where} ${refusalFor(candidate)}`);
      return;
    }
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      const key = URL_FILE_KEYS.find((name) => typeof record[name] === 'string');
      const value = key === undefined ? undefined : record[key];
      if (typeof value === 'string' && isPinnableUrl(value)) {
        urls.push(value.trim());
        return;
      }
      refused.push(
        typeof value === 'string'
          ? `${where} (${key}) ${refusalFor(value)}`
          : `${where}: no ${URL_FILE_KEYS.join('/')} key holds a URL — got ${describeJson(entry)}`,
      );
      return;
    }
    refused.push(`${where}: ${describeJson(entry)} is neither a URL nor an object with one`);
  });
  // One bad row refuses the file: a partial import is a mass-apply nobody asked for.
  if (refused.length > 0) {
    const shown = refused.slice(0, 3).join('; ');
    const more = refused.length > 3 ? `; and ${refused.length - 3} more` : '';
    throw new UsageError(
      `--from-file ${path}: ${refused.length} of ${parsed.length} entries cannot be imported (${shown}${more}) — nothing was imported`,
    );
  }
  return [...new Set(urls)];
}

function refusalFor(value: string): string {
  try {
    normalizeUrl(value);
    return 'is importable';
  } catch (cause) {
    return cause instanceof InvalidUrlError ? cause.message : `${JSON.stringify(value)} cannot be imported`;
  }
}

function describeJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const text = JSON.stringify(value);
  const shown = text.length <= 80 ? text : `${text.slice(0, 79)}…`;
  return typeof value === 'object' ? `the object ${shown}` : shown;
}

async function pinnedOwnerOf(store: Store, urls: string[], owner: string): Promise<string | null> {
  for (const url of urls) {
    try {
      const listing = await store.findListingByUrl(normalizeUrl(url));
      if (listing && listing.ownerId !== owner) return listing.ownerId;
    } catch {
      // An unpinnable URL never reaches here: the engine refuses the batch before this point.
    }
  }
  return null;
}

async function commandImport(args: string[], values: Record<string, unknown>): Promise<number> {
  const globals = readGlobals(values);
  const type = readType(values.type);
  const urls = [...args];
  if (typeof values['from-file'] === 'string') urls.push(...(await readUrlFile(values['from-file'])));
  const unique = [...new Set(urls)];
  if (unique.length === 0) {
    console.error('import: give at least one URL or --from-file');
    return 2;
  }
  if (globals.dryRun) {
    for (const url of unique) console.log(`would import ${url}`);
    return 0;
  }
  const { engine, store } = await openEngine(globals);
  try {
    const results = await engine.importUrls(unique, {
      ownerId: globals.owner,
      type,
      name: values.name as string | undefined,
      tags: (values.tag as string | string[] | undefined)
        ? Array.isArray(values.tag)
          ? (values.tag as string[])
          : [values.tag as string]
        : undefined,
      actor: callerActor(globals),
      fetchMode: globals.mode,
    });
    if (globals.json) {
      console.log(JSON.stringify(results, jsonReplacer, 2));
    } else {
      const rows = results.map((result) => [
        result.error ? 'error' : result.created ? 'imported' : 'updated',
        result.listing.url,
        healthCell(result.health, 'allowed'),
        healthCell(result.health, 'content'),
        healthCell(result.health, 'performance'),
        result.error ?? '',
      ]);
      console.log(table(['status', 'url', 'allowed', 'content', 'performance', 'note'], rows));
      const errors = results.filter((result) => result.error).length;
      console.log(`\n${results.length - errors} ok, ${errors} error(s), store ${globals.store}`);
    }
    return results.some((result) => result.error) ? 1 : 0;
  } catch (cause) {
    if (cause instanceof ListingDuplicateError) {
      // One page held twice by this owner: the kernel's sentence names both addresses and the
      // remedy; the CLI has nothing to add and must not print a stack for a verdict.
      console.error(cause.message);
      return 1;
    }
    if (cause instanceof ListingOwnedError) {
      // A listing has one owner, so the usual cause is a changed --owner/PRESENCEKIT_OWNER. The
      // kernel's sentence says what happened; the CLI, which sees one store, can also say whose.
      const pinnedBy = await pinnedOwnerOf(store, unique, globals.owner);
      console.error(
        pinnedBy ? `${cause.message} — this store pins it as owner ${JSON.stringify(pinnedBy)}` : cause.message,
      );
      return 1;
    }
    throw cause;
  } finally {
    await store.close();
  }
}

function summarizeCheck(result: CheckResult): string[] {
  return [
    result.refusal ? 'refused' : result.error ? 'error' : 'checked',
    result.listing.url,
    healthCell(result.health, 'allowed'),
    healthCell(result.health, 'content'),
    healthCell(result.health, 'performance'),
    driftCell(result.drift),
    result.error ?? '',
  ];
}

async function commandCheck(args: string[], values: Record<string, unknown>): Promise<number> {
  const globals = readGlobals(values);
  const { engine, store } = await openEngine(globals);
  try {
    // Resolve every named listing under this owner before fetching anything: another owner's row is
    // "no listing", never a checked row (and never that row's URL in the sentence).
    const listings = [];
    for (const arg of args) {
      const listing = await engine.ownedListing(globals.owner, arg);
      if (!listing) {
        console.error(`check: no listing ${arg}`);
        return 2;
      }
      listings.push(listing);
    }
    const results = await engine.check({
      ids: listings.map((listing) => listing.id),
      ownerId: globals.owner,
      all: Boolean(values.all),
      actor: callerActor(globals),
    });
    if (results.length === 0) {
      console.error('check: nothing matched (use --all, or pass ids/urls)');
      return 2;
    }
    if (globals.json) {
      console.log(JSON.stringify(results, jsonReplacer, 2));
    } else {
      console.log(
        table(['status', 'url', 'allowed', 'content', 'performance', 'drift', 'note'], results.map(summarizeCheck)),
      );
      const refused = results.filter((result) => result.refusal).length;
      const errors = results.filter((result) => result.error && !result.refusal).length;
      const checked = results.length - refused - errors;
      console.log(`\n${checked} checked, ${errors} error(s)${refused ? `, ${refused} refused` : ''}`);
    }
    return results.some((result) => result.error) ? 1 : 0;
  } finally {
    await store.close();
  }
}

async function commandDiff(args: string[], values: Record<string, unknown>): Promise<number> {
  const globals = readGlobals(values);
  if (args.length !== 1) {
    console.error('diff: give exactly one listing id or URL');
    return 2;
  }
  const { engine, store } = await openEngine(globals);
  try {
    // Three states, three sentences: no such listing (also: another owner's row), one observation (a
    // baseline), a comparison. `engine.diff` folds the first two into one null, so it cannot be the
    // only door here.
    const owned = await engine.ownedListing(globals.owner, args[0] as string);
    const state = owned ? await engine.diffState(owned.id) : null;
    if (!state) {
      console.error(`diff: no listing ${args[0]}`);
      return 2;
    }
    if (!state.report) {
      console.error(
        `diff: ${state.listing.url}: ${diffRefusal(state.observations)}; run presencekit check ${state.listing.id} first`,
      );
      return 2;
    }
    const report = state.report;
    if (globals.json) {
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }
    console.log(`${report.url}`);
    console.log(
      `from ${report.fromFetchedAt ?? '(no previous check)'} → ${report.toFetchedAt}  ` +
        `liveness ${report.counts.liveness}, policy ${report.counts.policy}, material ${report.counts.material}, cosmetic ${report.counts.cosmetic}`,
    );
    if (report.changes.length === 0) {
      console.log('\nno changes');
      return 0;
    }
    const rows = report.changes.map((change) => [
      change.severity,
      change.field,
      change.kind,
      truncateCell(change.before, 50),
      truncateCell(change.after, 50),
    ]);
    console.log(`\n${table(['severity', 'field', 'kind', 'before', 'after'], rows)}`);
    return 0;
  } finally {
    await store.close();
  }
}

async function commandList(values: Record<string, unknown>): Promise<number> {
  const globals = readGlobals(values);
  const status = readStatusFilter(values.status);
  const type = readType(values.type);
  const { engine, store } = await openEngine(globals);
  try {
    // The CLI's view is its own owner's rows — always, not only when `--owner` was typed. Before
    // this, a bare `list` (default owner `local`) printed every owner's rows in the store, so it
    // showed a listing whose id `show <id>` — same invocation, same owner — answered "no listing".
    // A store-wide view is not a CLI mode; `engine.list({ ownerId })` is what REST and MCP already pass.
    const ownerId = globals.owner;
    const summaries = await engine.list({
      ownerId,
      status: status ? [status] : undefined,
      type: type ? [type] : undefined,
      tag: values.tag as string | undefined,
    });
    if (globals.json) {
      console.log(JSON.stringify(summaries, jsonReplacer, 2));
      return 0;
    }
    if (summaries.length === 0) {
      // "no listings yet" is a claim about the store, and neither an empty *filtered* result nor an
      // empty *owner's view* supports it: before this check, `list --status applied` on a store full
      // of verified rows printed "no listings yet — try: presencekit import <url>", which was simply
      // false. So the sentence says which of the three things is true.
      const filters = [
        status ? `--status ${status}` : null,
        type ? `--type ${type}` : null,
        typeof values.tag === 'string' ? `--tag ${values.tag}` : null,
      ].filter((item): item is string => item !== null);
      const mine = await engine.list({ ownerId });
      if (filters.length > 0 && mine.length > 0) {
        console.log(
          `no listings match ${filters.join(' ')} — owner ${ownerId} has ${mine.length} listing(s); run presencekit list to see them`,
        );
        return 0;
      }
      // The caller's view is empty. Say so — never dress another owner's rows up as "the store".
      const others = (await engine.list({})).length - mine.length;
      console.log(
        others > 0
          ? `no listings for owner ${ownerId} — ${others} listing(s) in this store belong to another owner`
          : 'no listings yet — try: presencekit import <url>',
      );
      return 0;
    }
    const rows = summaries.map((summary) => [
      summary.listing.name ?? '-',
      summary.listing.url,
      summary.listing.type,
      summary.listing.status,
      healthCell(summary.health, 'allowed'),
      healthCell(summary.health, 'content'),
      healthCell(summary.health, 'performance'),
      summary.lastCheckedAt ?? 'never',
      driftCell(summary.drift),
    ]);
    console.log(
      table(['name', 'url', 'type', 'status', 'allowed', 'content', 'performance', 'last checked', 'drift'], rows),
    );
    console.log(`\n${summaries.length} listing(s), store ${globals.store}`);
    return 0;
  } finally {
    await store.close();
  }
}

async function commandShow(args: string[], values: Record<string, unknown>): Promise<number> {
  const globals = readGlobals(values);
  if (args.length !== 1) {
    console.error('show: give exactly one listing id or URL');
    return 2;
  }
  const { engine, store } = await openEngine(globals);
  try {
    const owned = await engine.ownedListing(globals.owner, args[0] as string);
    const detail = owned ? await engine.detail(owned.id) : null;
    if (!detail) {
      console.error(`show: no listing ${args[0]}`);
      return 2;
    }
    if (globals.json) {
      console.log(JSON.stringify(detail, null, 2));
      return 0;
    }
    const { listing } = detail;
    console.log(`${listing.name ?? '(unnamed)'}  ${listing.url}`);
    console.log(
      `id ${listing.id}  type ${listing.type}  status ${listing.status}  claim ${listing.claimState}  how ${listing.howWeKnow}`,
    );
    for (const score of detail.health) {
      console.log(
        `\n${score.axis}: ${score.status}${score.score === null ? '' : ` (${score.score}/100)`}  ${score.computedAt}`,
      );
      for (const check of score.checks) {
        const mark = check.ok === null ? '–' : check.ok ? '✓' : '✗';
        console.log(`  ${mark} ${check.id.padEnd(30)} ${check.detail}`);
      }
    }
    console.log(`\nobservations: ${detail.observations.length}, events: ${detail.events.length}`);
    return 0;
  } finally {
    await store.close();
  }
}

async function commandStatus(args: string[], values: Record<string, unknown>): Promise<number> {
  const globals = readGlobals(values);
  const target = args.length === 1 ? args[0] : null;
  const to = values.to;
  // Two different mistakes, and they answer different questions: "did you name a listing and a
  // status?" (usage, exit 2) versus "may this listing go there?" (refused, exit 1).
  if (!target || !isListingStatus(to)) {
    if (!target) console.error('status: give exactly one listing id or URL');
    if (!isListingStatus(to)) {
      console.error(`status: --to <status> is required; one of: ${LISTING_STATUSES.join(', ')}`);
    }
    return 2;
  }
  const { engine, store } = await openEngine(globals);
  try {
    const listing = await engine.ownedListing(globals.owner, target);
    // Another owner's row is "not found", never "forbidden" — the same rule the REST door keeps.
    if (!listing) {
      console.error(`status: no listing ${target}`);
      return 2;
    }
    const from = listing.status;
    try {
      const moved = await engine.transition(listing.id, to, callerActor(globals));
      if (globals.json) {
        console.log(JSON.stringify({ from, to: moved.status, listing: moved }, jsonReplacer, 2));
        return 0;
      }
      console.log(`${moved.name ?? '(unnamed)'}  ${moved.url}`);
      console.log(`status: ${from} → ${moved.status}`);
      return 0;
    } catch (error) {
      console.error(`status: ${error instanceof Error ? error.message : String(error)}`);
      // The allowed set is the kernel's own table, read at answer time — no second copy to drift.
      console.error(`allowed from ${from}: ${(ALLOWED_TRANSITIONS[from] ?? []).join(', ') || 'none'}`);
      return 1;
    }
  } finally {
    await store.close();
  }
}

function truncateCell(value: string | null, max: number): string {
  if (!value) return '';
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  return value instanceof Error ? { message: value.message } : value;
}

/**
 * The `serve` banner is one record, not four lines.
 *
 * Measured: printed through four `console.log` calls, a supervisor (or a test) that reads stdout
 * until it sees the URL line got a truncated banner **9 times in 40 starts** — the first write
 * arrived, the rest had not. One `write` of this size is atomic on a pipe (PIPE_BUF), so a reader
 * that stops at the URL already holds every line, including the owners it is about to authorise.
 */
export function serveBanner(info: { version: string; url: string; owners: string[] }): string {
  return [
    `presencekit ${info.version} on ${info.url}`,
    `  openapi: ${info.url}/openapi.json`,
    `  owners: ${info.owners.join(', ')}`,
    '  Ctrl-C to stop',
    '',
  ].join('\n');
}

async function commandServe(values: Record<string, unknown>): Promise<number> {
  const globals = readGlobals(values);
  // A port the OS cannot bind is a usage error, not a RangeError from `server.listen` — read it
  // before the store is opened or a socket is touched. 0 is legitimate: the OS assigns one and the
  // CLI prints the URL it got.
  const port = readNumber('--port', values.port, { min: 0, max: 65535 });
  const host = typeof values.host === 'string' ? values.host.trim() : undefined;
  if (host === '') throw new UsageError('--host: an empty host is not an interface');
  const { tokens, problems } = readTokenSpecs(values);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`serve: ${problem}`);
    return 2;
  }
  if (Object.keys(tokens).length === 0) {
    console.error(
      'serve: no tokens configured. Pass --token <token>:<owner> (repeatable), or set PRESENCEKIT_TOKENS="tok=owner,…" or PRESENCEKIT_TOKEN + PRESENCEKIT_OWNER.',
    );
    return 2;
  }
  const { engine, store } = await openEngine(globals);
  const server = await startServer({
    engine,
    tokens,
    ...(port !== undefined ? { port } : {}),
    ...(host !== undefined ? { host } : {}),
  });
  process.stdout.write(serveBanner({ version: REST_VERSION, url: server.url, owners: Object.values(tokens) }));
  const shutdown = async () => {
    await server.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise(() => {});
  return 0;
}

async function commandMcp(values: Record<string, unknown>): Promise<number> {
  const globals = readGlobals(values);
  const { engine, store } = await openEngine(globals);
  process.stderr.write(
    `presencekit ${MCP_VERSION} mcp — stdio JSON-RPC, owner ${globals.owner}, store ${globals.store}\n`,
  );
  try {
    await serveStdio({
      engine,
      ownerId: globals.owner,
      actor: globals.actor,
      onError: (cause) => process.stderr.write(`mcp: ${cause instanceof Error ? cause.message : String(cause)}\n`),
    });
    return 0;
  } finally {
    await store.close();
  }
}

/** A token map with no prototype, so a token named `constructor` or `__proto__` is a key, not a lookup. */
export type TokenMap = Record<string, string>;

export interface TokenSpecs {
  tokens: TokenMap;
  problems: string[];
}

/**
 * Read the static token map out of `--token`, `PRESENCEKIT_TOKENS` and `PRESENCEKIT_TOKEN` +
 * `PRESENCEKIT_OWNER`. Every spec is answered: one that cannot be read is a sentence, never a
 * silent drop, because a token map is an authorisation decision — an operator who believes two
 * tokens are live and runs one has configured the opposite of what they asked for.
 *
 * The separator is the *last* `:` or `=` in the spec, so a base64 token that carries `=` padding
 * (`YWI=:alice`) keeps its padding instead of being split one character short.
 *
 * The sentences never echo the token (a credential); owners are named, since the CLI already
 * prints them and they are what the operator is trying to fix.
 */
export function readTokenSpecs(
  values: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): TokenSpecs {
  const tokens: TokenMap = Object.create(null) as TokenMap;
  const seen = new Map<string, string>(); // token -> where it was first declared
  const problems: string[] = [];

  const addPair = (rawToken: string, rawOwner: string, label: string) => {
    const token = rawToken.trim();
    const owner = rawOwner.trim();
    if (token === '') {
      problems.push(`${label} has an empty token`);
      return;
    }
    if (owner === '') {
      problems.push(`${label} has an empty owner: expected <token>:<owner>`);
      return;
    }
    if (/\s/.test(token)) {
      problems.push(`${label} has whitespace in its token, which can never be presented in an Authorization header`);
      return;
    }
    const first = seen.get(token);
    if (first !== undefined) {
      if (tokens[token] !== owner) {
        problems.push(
          `${first} and ${label} name the same token for two different owners (${tokens[token]}, ${owner}) — one token, one owner`,
        );
      }
      return;
    }
    seen.set(token, label);
    tokens[token] = owner;
  };

  const add = (spec: string, label: string) => {
    const trimmed = spec.trim();
    if (trimmed === '') return; // an empty entry in a comma-separated list is a trailing comma
    const separator = Math.max(trimmed.lastIndexOf(':'), trimmed.lastIndexOf('='));
    if (separator === -1) {
      problems.push(`${label} has no owner: expected <token>:<owner> (or <token>=<owner>)`);
      return;
    }
    addPair(trimmed.slice(0, separator), trimmed.slice(separator + 1), label);
  };

  const fromFlags = values.token;
  const flagSpecs = Array.isArray(fromFlags) ? fromFlags : fromFlags ? [fromFlags as string] : [];
  flagSpecs.forEach((spec, index) => add(String(spec), `--token ${index + 1} of ${flagSpecs.length}`));

  const fromEnv = env.PRESENCEKIT_TOKENS;
  if (fromEnv) {
    const envSpecs = fromEnv.split(',');
    envSpecs.forEach((spec, index) => add(spec, `PRESENCEKIT_TOKENS entry ${index + 1} of ${envSpecs.length}`));
  }

  const singleToken = env.PRESENCEKIT_TOKEN;
  const singleOwner = env.PRESENCEKIT_OWNER;
  if (singleToken && singleOwner) {
    addPair(singleToken, singleOwner, 'PRESENCEKIT_TOKEN/PRESENCEKIT_OWNER');
  } else if (singleToken) {
    problems.push('PRESENCEKIT_TOKEN is set without PRESENCEKIT_OWNER — both are required, or use PRESENCEKIT_TOKENS');
  } else if (singleOwner) {
    problems.push('PRESENCEKIT_OWNER is set without PRESENCEKIT_TOKEN — both are required, or use PRESENCEKIT_TOKENS');
  }

  return { tokens, problems };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return 0;
  }

  const normalized = command === '--version' || command === '-v' ? 'version' : command;

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: false,
      options: {
        store: { type: 'string' },
        owner: { type: 'string' },
        actor: { type: 'string' },
        mode: { type: 'string' },
        type: { type: 'string' },
        tag: { type: 'string', multiple: true },
        name: { type: 'string' },
        status: { type: 'string' },
        to: { type: 'string' },
        'from-file': { type: 'string' },
        'min-interval': { type: 'string' },
        'check-links': { type: 'string' },
        'check-images': { type: 'string' },
        'link-scope': { type: 'string' },
        port: { type: 'string' },
        host: { type: 'string' },
        token: { type: 'string', multiple: true },
        json: { type: 'boolean' },
        snapshot: { type: 'boolean' },
        all: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
  } catch (cause) {
    console.error(cause instanceof Error ? cause.message : String(cause));
    return 2;
  }

  const { values } = parsed;
  const positionals = parsed.positionals as string[];

  if (values.help) {
    console.log(HELP);
    return 0;
  }

  switch (normalized) {
    case 'version':
      console.log('presencekit 0.0.0');
      return 0;
    case 'import':
      return commandImport(positionals, values);
    case 'check':
      return commandCheck(positionals, values);
    case 'diff':
      return commandDiff(positionals, values);
    case 'list':
      return commandList(values);
    case 'show':
      return commandShow(positionals, values);
    case 'status':
      return commandStatus(positionals, values);
    case 'serve':
      return commandServe(values);
    case 'mcp':
      return commandMcp(values);
    case 'discovery':
      console.log(
        'discovery provider: null — this CLI configures none, and import/check/list work without one.\n' +
          'A provider is supplied by whichever host mounts the kernel (startServer({ discovery }));\n' +
          'presencekit serve reports the name it was given under GET /api/discovery.',
      );
      return 0;
    default:
      console.error(`unknown command: ${normalized}\n`);
      console.log(HELP);
      return 2;
  }
}

/**
 * Is this module the process entry point?
 *
 * `process.argv[1]` is the path the OS was handed; `import.meta.url` is the file Node actually
 * loaded. They are the same file but rarely the same string:
 *  - a symlinked path — macOS `/var` → `/private/var` (so every `mktemp -d`), a `node_modules/.bin`
 *    shim, a scratch tree — resolves to its target before Node records the module URL;
 *  - a path with a space, `#` or `%` is percent-encoded in the URL (` ` → `%20`).
 * Comparing `import.meta.url === \`file://${argv[1]}\`` therefore said "not the entry point" for a
 * CLI that *was* the entry point, and the process exited 0 having done nothing, silently.
 * Decode the URL and compare real paths instead.
 */
export function isEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  let self: string;
  try {
    self = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
  const realpath = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      // A path that cannot be resolved is compared as given: still never equal by accident.
      return path;
    }
  };
  return realpath(argv1) === realpath(self);
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((cause) => {
      // A store spec the environment cannot open, a file that is not there, a listing that is not a
      // URL: these are usage errors. One line naming the remedy, exit 2 — not a stack trace that
      // buries the sentence.
      if (
        cause instanceof StoreSpecError ||
        cause instanceof StoreReadError ||
        cause instanceof UsageError ||
        cause instanceof InvalidUrlError ||
        cause instanceof InvalidTypeError
      ) {
        console.error(cause.message);
        process.exitCode = 2;
        return;
      }
      console.error(cause instanceof Error ? cause.stack ?? cause.message : String(cause));
      process.exitCode = 1;
    });
}
