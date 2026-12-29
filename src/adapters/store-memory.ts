import type {
  HealthScore,
  Listing,
  ListingEvent,
  ListingFilter,
  Observation,
  Store,
} from '../core/types.js';

/** In-memory store. Useful for tests and for a one-shot CLI run without a data dir. */
export class MemoryStore implements Store {
  readonly name = 'memory';
  private listings = new Map<string, Listing>();
  private observations = new Map<string, Observation[]>();
  private health = new Map<string, HealthScore[]>();
  private events = new Map<string, ListingEvent[]>();

  async init(): Promise<void> {}

  async putListing(listing: Listing): Promise<Listing> {
    this.listings.set(listing.id, clone(listing));
    return clone(listing);
  }

  async getListing(id: string): Promise<Listing | null> {
    const found = this.listings.get(id);
    return found ? clone(found) : null;
  }

  async findListingByUrl(url: string): Promise<Listing | null> {
    for (const listing of this.listings.values()) if (listing.url === url) return clone(listing);
    return null;
  }

  async listListings(filter: ListingFilter = {}): Promise<Listing[]> {
    return [...this.listings.values()]
      .filter((listing) => (filter.ownerId ? listing.ownerId === filter.ownerId : true))
      .filter((listing) => (filter.status?.length ? filter.status.includes(listing.status) : true))
      .filter((listing) => (filter.type?.length ? filter.type.includes(listing.type) : true))
      .filter((listing) => (filter.tag ? listing.tags.includes(filter.tag) : true))
      .sort((a, b) => a.url.localeCompare(b.url))
      .map(clone);
  }

  async appendObservation(observation: Observation): Promise<void> {
    const list = this.observations.get(observation.listingId) ?? [];
    list.push(clone(observation));
    this.observations.set(observation.listingId, list);
  }

  async latestObservation(listingId: string): Promise<Observation | null> {
    const list = this.observations.get(listingId) ?? [];
    return list.length ? clone(list[list.length - 1] as Observation) : null;
  }

  async previousObservation(listingId: string): Promise<Observation | null> {
    const list = this.observations.get(listingId) ?? [];
    return list.length >= 2 ? clone(list[list.length - 2] as Observation) : null;
  }

  async listObservations(listingId: string, limit = 50): Promise<Observation[]> {
    const list = this.observations.get(listingId) ?? [];
    return list.slice(-limit).map(clone);
  }

  async appendHealthScores(scores: HealthScore[]): Promise<void> {
    for (const score of scores) {
      const list = this.health.get(score.listingId) ?? [];
      list.push(clone(score));
      this.health.set(score.listingId, list);
    }
  }

  async latestHealth(listingId: string): Promise<HealthScore[]> {
    const list = this.health.get(listingId) ?? [];
    const latest = new Map<string, HealthScore>();
    for (const score of list) latest.set(score.axis, score);
    return [...latest.values()].map(clone);
  }

  async listHealthScores(listingId: string, limit = 30): Promise<HealthScore[]> {
    const list = this.health.get(listingId) ?? [];
    return list.slice(-limit).map(clone);
  }

  async appendEvent(event: ListingEvent): Promise<void> {
    const list = this.events.get(event.listingId) ?? [];
    list.push(clone(event));
    this.events.set(event.listingId, list);
  }

  async listEvents(listingId: string, limit = 50): Promise<ListingEvent[]> {
    const list = this.events.get(listingId) ?? [];
    return list.slice(-limit).map(clone);
  }

  async close(): Promise<void> {}
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
