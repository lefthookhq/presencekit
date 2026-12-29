import type { DiscoveredCandidate, DiscoveryProvider } from './types.js';

/**
 * The null provider is the conformance baseline: everything except "find new
 * surfaces" must work with zero discovery configured. Self-hosters get a
 * working product with pin + import only.
 */
export const nullDiscoveryProvider: DiscoveryProvider = {
  name: 'null',
  async query() {
    return [] as DiscoveredCandidate[];
  },
};

export function createNullDiscoveryProvider(): DiscoveryProvider {
  return nullDiscoveryProvider;
}

export function assertDiscoveryPort(provider: DiscoveryProvider): void {
  if (typeof provider.query !== 'function') {
    throw new Error(`discovery provider ${provider.name} does not implement query()`);
  }
}

/** Re-exported shape so providers are written against the port, not a vendor. */
export type { DiscoveredCandidate, DiscoveryProvider };
