import type { ListingStatus, ListingType } from './types.js';

/** A channel label can be more specific than the scoring profile of its pinned URL. */
export type DistributionType = ListingType | 'directory' | 'registry' | 'repository';
export type DistributionPriority = 'active' | 'planned' | 'deferred' | 'excluded';

export interface DistributionDestination {
  id: string;
  name: string;
  types: readonly DistributionType[];
}

export interface DistributionTarget {
  destinationId: string;
  type: DistributionType;
}

export interface DistributionStrategy {
  ecosystem: string;
  priority: DistributionPriority;
  targets: readonly DistributionTarget[];
}

/** Explicit association with an existing record. A URL match alone cannot establish ownership. */
export interface DistributionListing extends DistributionTarget {
  ecosystem: string;
  id: string;
  url: string;
  status: ListingStatus;
}

/** The caller resolves access and supplies one workspace at a time. */
export interface DistributionInput {
  destinations: readonly DistributionDestination[];
  strategies: readonly DistributionStrategy[];
  listings: readonly DistributionListing[];
}

export interface DistributionRow extends DistributionTarget {
  name: string;
  ecosystem: string;
  priority: DistributionPriority;
  listings: Pick<DistributionListing, 'id' | 'url' | 'status'>[];
  opportunity: boolean;
}

// Exhaustive maps keep this browser-safe module standalone and make vocabulary drift a build error.
const types: Record<DistributionType, true> = {
  directory: true, registry: true, repository: true, marketplace: true, app_store: true,
  partner_directory: true, industry_directory: true, review_site: true, other: true,
};
const statuses: Record<ListingStatus, true> = {
  target: true, verified: true, applied: true, in_review: true,
  live: true, rejected: true, declined: true, lapsed: true,
};
const priorities: Record<DistributionPriority, true> = {
  active: true, planned: true, deferred: true, excluded: true,
};

function requireValid(valid: unknown, message: string): asserts valid {
  if (!valid) throw new TypeError(message);
}

function array(value: unknown): boolean {
  return Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim();
}

function slug(value: unknown): boolean {
  return text(value) && /^[a-z0-9][a-z0-9_-]*$/.test(value);
}

function evidenceUrl(value: unknown): boolean {
  if (!text(value) || !/^https?:\/\//i.test(value)) return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password;
}

function key(ecosystem: string, target: DistributionTarget): string {
  return [ecosystem, target.destinationId, target.type].join(':');
}

/**
 * Preserve strategy and target order, including paused channels and existing records.
 * An opportunity indicates a gap in coverage. Only active gaps are eligible for discovery.
 * The plan itself never schedules work, fetches pages or modifies listings.
 */
export function planDistribution(input: DistributionInput): DistributionRow[] {
  requireValid(array(input?.destinations) && array(input.strategies)
    && array(input.listings), 'Expected destinations, strategies and listings arrays');
  const destinations = new Map<string, DistributionDestination>();
  for (const destination of input.destinations) {
    requireValid(slug(destination?.id) && text(destination.name), 'Invalid destination');
    requireValid(!destinations.has(destination.id), 'Duplicate destination');
    requireValid(array(destination.types) && destination.types.length, 'Missing destination types');
    for (const type of destination.types) {
      requireValid(text(type) && Object.hasOwn(types, type), 'Unknown destination type');
    }
    requireValid(new Set(destination.types).size === destination.types.length, 'Duplicate destination type');
    destinations.set(destination.id, destination);
  }

  const ecosystems = new Set<string>();
  const rows = new Map<string, DistributionRow>();
  for (const strategy of input.strategies) {
    requireValid(slug(strategy?.ecosystem) && array(strategy.targets), 'Invalid strategy');
    const { ecosystem, priority } = strategy;
    requireValid(!ecosystems.has(ecosystem), 'Duplicate ecosystem');
    ecosystems.add(ecosystem);
    requireValid(text(priority) && Object.hasOwn(priorities, priority), 'Unknown strategy priority');
    for (const target of strategy.targets) {
      const destination = destinations.get(target?.destinationId);
      requireValid(destination && destination.types.includes(target.type), 'Unsupported destination or type');
      const id = key(ecosystem, target);
      requireValid(!rows.has(id), 'Duplicate distribution target');
      rows.set(id, {
        destinationId: destination.id, name: destination.name, type: target.type, ecosystem, priority,
        listings: [], opportunity: priority === 'active' || priority === 'planned',
      });
    }
  }

  const seen = new Set<string>();
  for (const listing of input.listings) {
    requireValid(text(listing?.id) && evidenceUrl(listing.url), 'Invalid listing evidence');
    requireValid(text(listing.status) && Object.hasOwn(statuses, listing.status), 'Unknown listing status');
    requireValid(!seen.has(listing.id), 'Duplicate listing');
    seen.add(listing.id);
    requireValid(slug(listing.ecosystem) && slug(listing.destinationId) && slug(listing.type), 'Invalid listing target');
    const row = rows.get(key(listing.ecosystem, listing));
    requireValid(row, 'Listing has no matching target');
    row.listings.push({ id: listing.id, url: listing.url, status: listing.status });
    row.opportunity = false;
  }
  return [...rows.values()];
}

/** Validate a decoded payload before saving it. Errors never include supplied data. */
export function validateDistribution(input: unknown): asserts input is DistributionInput {
  planDistribution(input as DistributionInput);
}
