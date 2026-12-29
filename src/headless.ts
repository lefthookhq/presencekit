import { PresenceError, type PresenceClient, type ListingView, type DriftChange } from './client.js';

export interface ListingsState {
  listings: readonly ListingView[];
  busy: boolean;
  loaded: boolean;
  error: string | null;
  comparisons: ReadonlyMap<string, DriftChange[] | null>;
}

/** One store per client/session. No renderer, browser globals or implicit requests. */
export function createListingsStore(client: PresenceClient) {
  const initial: ListingsState = {
    listings: [], busy: false, loaded: false, error: null, comparisons: new Map()
  };
  let state = initial;
  const listeners = new Set<() => void>();
  function update(patch: Partial<ListingsState>) {
    state = { ...state, ...patch };
    listeners.forEach(listener => listener());
  }

  async function run(task: () => Promise<Partial<ListingsState>>) {
    if (state.busy) return false;
    update({busy: true, error: null});
    let patch: Partial<ListingsState>;
    try {
      patch = await task();
    } catch (error) {
      const denied = error instanceof PresenceError && [401, 403].includes(error.status);
      update({ ...(denied ? initial : {}), busy: false,
        error: error instanceof PresenceError ? error.message : 'Unable to update. Refresh to try again.' });
      return false;
    }
    update({...patch, busy: false});
    return true;
  }

  async function load() {
    return { listings: await client.list(), loaded: true, comparisons: new Map<string, DriftChange[] | null>() };
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh: () => run(load),
    importUrl: client.importUrl && ((url: string) => run(async () => {
      await client.importUrl!(url.trim());
      return load();
    })),
    recheck: client.recheck && ((id: string) => run(async () => {
      await client.recheck!(id);
      return load();
    })),
    toggleComparison: client.diff && ((id: string) => run(async () => {
      const comparisons = new Map(state.comparisons);
      if (!comparisons.delete(id)) comparisons.set(id, await client.diff!(id));
      return {comparisons};
    })),
  };
}
