'use client';
import { createContext, createElement as h, useContext, useEffect, useRef, useMemo, useSyncExternalStore, type HTMLAttributes, type ReactNode } from 'react';
import { createListingsStore } from './headless.js';
import { mountListingsStore } from './browser.js';
import { axes, type ListingView, type PresenceClient, type DriftChange } from './client.js';

const Context = createContext<{client: PresenceClient; store: ReturnType<typeof createListingsStore>} | null>(null);
export function PresenceProvider({client, children}: {client: PresenceClient; children?: ReactNode}) {
  const value = useMemo(() => ({client, store: createListingsStore(client)}), [client]);
  return h(Context.Provider, {value}, children);
}
function usePresenceContext() {
  const client = useContext(Context);
  if (!client) throw Error('Wrap this component in PresenceProvider.');
  return client;
}
export function usePresenceClient() {
  return usePresenceContext().client;
}

/** Subscribers under one provider share results and commands. Renders no elements. */
export function useListings() {
  const {store} = usePresenceContext();
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => {
    const state = store.getSnapshot();
    if (!state.loaded && !state.error) void store.refresh();
  }, [store]);
  const {refresh, importUrl, recheck, toggleComparison} = store;
  return {...snapshot, refresh, importUrl, recheck, toggleComparison};
}

export function ListingTable(props: Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'dangerouslySetInnerHTML'>) {
  const {store} = usePresenceContext();
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const view = mountListingsStore(host.current!, store);
    return () => view.destroy();
  }, [store]);
  return h('div', {...props, ref: host});
}
type RootProps<T> = Omit<HTMLAttributes<T>, 'children' | 'dangerouslySetInnerHTML'>;
export function HealthIndicator({listing, className, ...props}: RootProps<HTMLDListElement> & {listing: ListingView}) {
  return h('dl', {...props, className:className ? 'pk-scores ' + className : 'pk-scores'}, axes.map(axis => {
    const { score, status } = listing.axes[axis];
    return h('div', {key:axis, 'data-axis':axis}, h('dt', null, axis),
      h('dd', {'data-status':status}, score === null ? status : score + ' · ' + status));
  }));
}
export function DriftComparison({changes, className, ...props}: RootProps<HTMLDivElement> & {changes: DriftChange[] | null}) {
  return h('div', {...props, className:className ? 'pk-drift ' + className : 'pk-drift'}, !changes?.length ? (changes ? 'No changes.' : 'Baseline saved.') :
    changes.map(({field, severity, before, after}, index) => h('div', {key:index, 'data-severity':severity},
      h('strong', null, field + ' · ' + severity),
      h('dl', null, h('dt', null, 'Before'), h('dd', null, before ?? 'Not present'),
        h('dt', null, 'Now'), h('dd', null, after ?? 'Not present')))));
}
