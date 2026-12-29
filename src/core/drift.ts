import { collapse, decodeEntities, normalizeUrl, urlIdentity } from './extract.js';
import { contentSkipReason, servesContent } from './health.js';
import type {
  DriftChange,
  DriftReport,
  DriftSeverity,
  ListingFacts,
  Observation,
  ObservationIdentity,
} from './types.js';

const SEVERITY_ORDER: DriftSeverity[] = ['liveness', 'policy', 'material', 'cosmetic'];

function norm(value: string | null): string {
  if (!value) return '';
  return collapse(decodeEntities(value))
    .toLowerCase()
    .replace(/[\s]+/g, ' ')
    .replace(/[“”"'’]/g, '"')
    .replace(/[—–]/g, '-')
    .replace(/[.,;:!?]+$/g, '')
    .trim();
}

function compareScalar(
  field: string,
  before: string | null,
  after: string | null,
  severityWhenChanged: DriftSeverity,
  cosmeticIfEquivalent = true,
): DriftChange | null {
  const b = before ?? null;
  const a = after ?? null;
  if (b === a) return null;
  if (b === null && a !== null) {
    return { field, kind: 'added', severity: 'material', before: b, after: a, note: `${field} appeared` };
  }
  if (b !== null && a === null) {
    return { field, kind: 'removed', severity: 'material', before: b, after: a, note: `${field} disappeared` };
  }
  if (cosmeticIfEquivalent && norm(b) === norm(a)) {
    return { field, kind: 'changed', severity: 'cosmetic', before: b, after: a, note: `${field}: formatting only` };
  }
  return { field, kind: 'changed', severity: severityWhenChanged, before: b, after: a, note: `${field} changed` };
}

function compareList(
  field: string,
  before: string[],
  after: string[],
  removedSeverity: DriftSeverity,
  addedSeverity: DriftSeverity,
  identity: (value: string) => string = norm,
): DriftChange | null {
  const b = new Set(before.map(identity).filter(Boolean));
  const a = new Set(after.map(identity).filter(Boolean));
  const removed = [...b].filter((item) => !a.has(item));
  const added = [...a].filter((item) => !b.has(item));
  if (removed.length === 0 && added.length === 0) return null;
  if (removed.length > 0 && added.length > 0) {
    return {
      field,
      kind: 'changed',
      severity: worst(removedSeverity, addedSeverity),
      before: before.join(' | '),
      after: after.join(' | '),
      note: `${field}: -${removed.length} +${added.length}`,
    };
  }
  if (removed.length > 0) {
    return {
      field,
      kind: 'removed',
      severity: removedSeverity,
      before: before.join(' | '),
      after: after.join(' | '),
      note: `${field}: removed ${removed.slice(0, 3).join(', ')}`,
    };
  }
  return {
    field,
    kind: 'added',
    severity: addedSeverity,
    before: before.join(' | '),
    after: after.join(' | '),
    note: `${field}: added ${added.slice(0, 3).join(', ')}`,
  };
}

function worst(a: DriftSeverity, b: DriftSeverity): DriftSeverity {
  return SEVERITY_ORDER.indexOf(a) <= SEVERITY_ORDER.indexOf(b) ? a : b;
}

/**
 * A typed classifier, not chat judgement. A false "material" trains people to
 * ignore the digest; a false "cosmetic" loses a listing.
 */
export function classifyField(field: string, kind: DriftChange['kind']): DriftSeverity {
  switch (field) {
    case 'httpStatus':
    case 'canonical':
    case 'finalUrl':
      return 'liveness';
    case 'rules':
    case 'programUrl':
    case 'bannedClaims':
      return 'policy';
    case 'links':
      return kind === 'removed' ? 'material' : 'cosmetic';
    case 'images':
      return kind === 'removed' ? 'material' : 'cosmetic';
    case 'jsonLdTypes':
      return kind === 'removed' ? 'material' : 'cosmetic';
    case 'title':
      return 'cosmetic';
    default:
      return 'material';
  }
}

/** The shape both `diffFacts` and a content baseline need: enough to know whether a document was read. */
type Comparable = {
  facts: ListingFacts;
  httpStatus: number;
  fetch?: { finalUrl: string };
  noContent?: boolean;
  identity?: ObservationIdentity;
};

export interface DiffOptions {
  /**
   * The observation the **content** fields are compared with. Defaults to `previous`, which is right
   * when the predecessor served a document. After a failed read the caller passes the last reliable
   * observation, so liveness still comes from the immediate predecessor while content comes from the
   * last check that actually read the page.
   */
  contentBaseline?: Comparable | null;
}

export function diffFacts(previous: Comparable | null, next: Comparable | null, options: DiffOptions = {}): DriftChange[] {
  // The first observation of a listing is a baseline, not drift.
  if (!previous || !next) return [];
  const changes: DriftChange[] = [];
  const push = (change: DriftChange | null) => {
    if (change) changes.push(change);
  };

  push(
    compareScalar('httpStatus', String(previous.httpStatus), String(next.httpStatus), 'liveness', false),
  );
  const prevFinal = previous.fetch?.finalUrl ? safeNormalize(previous.fetch.finalUrl) : null;
  const nextFinal = next.fetch?.finalUrl ? safeNormalize(next.fetch.finalUrl) : null;
  if (prevFinal !== nextFinal) {
    push({
      field: 'finalUrl',
      kind: 'changed',
      severity: 'liveness',
      before: prevFinal,
      after: nextFinal,
      note: 'page resolved to a different URL',
    });
  }

  // Content is compared only between two observations that served a document: a response with no
  // representation (204 / 205), a refusal or an error page has no facts on one side, so every content
  // field would read as removed or added — exactly the fabrication measured (a 204 with generic
  // markup, and the refused check above). The availability change above is the real event and stays.
  const baseline = options.contentBaseline === undefined ? previous : options.contentBaseline;
  if (!baseline || !servesContent(baseline) || !servesContent(next)) return changes;

  const a = baseline.facts;
  const b = next.facts;

  push(compareScalar('name', a.name, b.name, 'material'));
  push(compareScalar('title', a.title, b.title, 'cosmetic'));
  push(compareScalar('description', a.description, b.description, 'material'));
  push(compareScalar('canonical', a.canonical, b.canonical, 'liveness'));

  push(compareList('categories', a.categories, b.categories, 'material', 'material'));
  push(compareList('claims', a.claims, b.claims, 'material', 'material'));
  push(compareList('links', a.links, b.links, 'material', 'cosmetic', urlIdentity));
  push(compareList('images', a.images, b.images, 'material', 'cosmetic', urlIdentity));
  push(compareList('jsonLdTypes', a.jsonLdTypes, b.jsonLdTypes, 'material', 'cosmetic'));

  return changes;
}

function safeNormalize(url: string): string {
  try {
    return normalizeUrl(url);
  } catch {
    return url;
  }
}

export interface DriftReportOptions {
  /** The observation the content fields were compared with; defaults to `previous`. */
  contentBaseline?: Observation | null;
}

export function buildDriftReport(
  listing: { id: string; url: string },
  previous: Observation | null,
  next: Observation,
  options: DriftReportOptions = {},
): DriftReport {
  const baseline = options.contentBaseline === undefined ? previous : options.contentBaseline;
  const changes = diffFacts(previous, next, { contentBaseline: baseline });
  const counts: Record<DriftSeverity, number> = { cosmetic: 0, material: 0, policy: 0, liveness: 0 };
  for (const change of changes) counts[change.severity] += 1;
  const compared = servesContent(next);
  const skipped = contentSkipReason(next);
  return {
    listingId: listing.id,
    url: listing.url,
    fromObservationId: previous?.id ?? null,
    toObservationId: next.id,
    fromFetchedAt: previous?.fetchedAt ?? null,
    toFetchedAt: next.fetchedAt,
    changes,
    counts,
    contentFrom:
      compared && baseline && servesContent(baseline)
        ? {
            observationId: baseline.id,
            fetchedAt: baseline.fetchedAt,
            httpStatus: baseline.httpStatus,
          }
        : null,
    contentSkipped: skipped
      ? skipped
      : baseline && servesContent(baseline)
        ? null
        : 'no earlier readable observation: this check is the content baseline',
  };
}

/** Feed ranking helper: liveness and policy outrank cosmetic churn. */
export function driftWeight(report: DriftReport): number {
  return report.counts.liveness * 100 + report.counts.policy * 40 + report.counts.material * 10 + report.counts.cosmetic;
}

export function hasMaterialDrift(report: DriftReport): boolean {
  return report.counts.liveness > 0 || report.counts.policy > 0 || report.counts.material > 0;
}
