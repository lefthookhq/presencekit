import { createListingsStore } from './headless.js';
import { axes, type DriftChange, type ListingView, type PresenceClient } from './client.js';

// Text from listings is untrusted. Keep it out of markup and link attributes.
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function healthIndicator(row: ListingView) {
  const scores = element('dl');
  scores.className = 'pk-scores';
  for (const axis of axes) {
    const { score, status } = row.axes[axis];
    const group = element('div');
    group.dataset.axis = axis;
    const label = element('dt', axis);
    const value = element('dd', score === null ? status : score + ' · ' + status);
    value.dataset.status = status;
    group.append(label, value);
    scores.append(group);
  }
  return scores;
}

export function driftComparison(changes: DriftChange[] | null) {
  const result = element('div');
  result.className = 'pk-drift';
  if (!changes?.length) result.textContent = changes ? 'No changes.' : 'Baseline saved.';
  for (const change of changes ?? []) {
    const fields = element('dl');
    fields.dataset.severity = change.severity;
    fields.append(element('dt', 'Before'), element('dd', change.before ?? 'Not present'),
      element('dt', 'Now'), element('dd', change.after ?? 'Not present'));
    result.append(element('strong', change.field + ' · ' + change.severity), fields);
  }
  return result;
}

export function mountListings(container: HTMLElement, client: PresenceClient) {
  return mountListingsStore(container, createListingsStore(client));
}

export function mountListingsStore(container: HTMLElement, store: ReturnType<typeof createListingsStore>) {
  const root = element('section');
  root.className = 'pk-listings';
  root.setAttribute('aria-label', 'Tracked listings');
  const notice = element('p');
  notice.setAttribute('role', 'status');
  const rows = element('div');
  const form = element('form');
  const input = element('input');
  input.type = 'url';
  input.placeholder = 'https://example.com/partners/company';
  input.required = true;
  const label = element('label', 'Listing URL');
  label.append(input);
  form.append(label, element('button', 'Import and check'));
  if (store.importUrl) root.append(form);
  const heading = element('header');
  const title = element('h2', 'Tracked listings');
  const refresh = element('button', 'Refresh');
  refresh.type = 'button';
  heading.append(title, refresh);
  root.prepend(heading);
  root.append(notice, rows);
  container.append(root);
  let destroyed = false;


  function rowView(row: ListingView) {
    const article = element('article');
    article.append(element('strong', row.name || row.url));
    if (row.name) article.append(element('p', row.url));
    if (row.lastCheckedAt && Number.isFinite(Date.parse(row.lastCheckedAt))) {
      const checked = element('time', 'Checked ' + new Date(row.lastCheckedAt).toLocaleString());
      checked.dateTime = row.lastCheckedAt;
      article.append(checked);
    }
    article.append(healthIndicator(row));
    const actions = element('div');
    actions.className = 'pk-actions';
    const detail = element('div');
    if (store.recheck) {
      const check = element('button', 'Recheck');
      check.setAttribute('aria-label', 'Recheck ' + row.url);
      check.onclick = () => void run(() => store.recheck!(row.id));
      actions.append(check);
    }
    if (row.changes && store.toggleComparison) {
      const compare = element('button', 'Compare changes');
      compare.setAttribute('aria-label', 'Compare changes for ' + row.url);
      const comparisons = store.getSnapshot().comparisons;
      compare.setAttribute('aria-expanded', String(comparisons.has(row.id)));
      if (comparisons.has(row.id)) detail.append(driftComparison(comparisons.get(row.id)!));
      compare.onclick = () => void run(() => store.toggleComparison!(row.id));
      actions.append(compare);
    } else {
      actions.append(element('span', row.changes === null ? 'Baseline' :
        row.changes + (row.changes === 1 ? ' change' : ' changes')));
    }
    article.append(actions, detail);
    return article;
  }

  let focused: HTMLElement | null = null;
  function render() {
    const {listings, busy, error, loaded} = store.getSnapshot();
    if (busy) {
      const active = document.activeElement;
      focused = active instanceof HTMLElement && root.contains(active) ? active : null;
      root.setAttribute('aria-busy', 'true');
      root.querySelectorAll('button,input').forEach(node => node.setAttribute('disabled', ''));
      notice.textContent = 'Updating…';
      return;
    }
    rows.replaceChildren(...listings.map(rowView));
    notice.textContent = error ?? (loaded && !listings.length ? 'No listings yet.' : '');
    root.removeAttribute('aria-busy');
    root.querySelectorAll('button,input').forEach(node => node.removeAttribute('disabled'));
    if (focused && document.activeElement === document.body) {
      const label = focused.getAttribute('aria-label');
      const next = focused.isConnected ? focused : Array.from(root.querySelectorAll('button'))
        .find(button => label && button.getAttribute('aria-label') === label);
      next?.focus({ preventScroll: true });
    }
    focused = null;
  }

  async function run(task: () => Promise<boolean>) {
    if (!destroyed) return task();
  }
  refresh.onclick = () => void run(store.refresh);
  form.onsubmit = event => {
    event.preventDefault();
    if (store.importUrl) void run(() => store.importUrl!(input.value)).then(success => {
      if (success && !destroyed) form.reset();
    });
  };
  const unsubscribe = store.subscribe(render);
  render();
  const state = store.getSnapshot();
  const ready = state.loaded || state.busy || state.error ? Promise.resolve() : run(store.refresh);
  return { ready, refresh: () => run(store.refresh), destroy() {
    destroyed = true;
    unsubscribe();
    root.remove();
  } };
}
