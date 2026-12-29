/**
 * robots.txt, as RFC 9309 defines it — not as a prefix scan.
 *
 * The first version of the adapter checked each `Allow:` prefix before any `Disallow:` prefix and
 * used `path.startsWith(pattern)`. Three things follow from that, all measured on the built CLI:
 *
 *  - `Allow: /` beside `Disallow: /private/` allowed `/private/…`, because the allow list was read
 *    first — RFC 9309 §2.2.2 says the **longest** match wins, and on a tie the allow wins;
 *  - `*` and a trailing `$` are part of the grammar and were read as literal characters, so
 *    `Disallow: /*\/draft` and `Disallow: /page$` restricted nothing (and a literal `$` blocked
 *    nothing where the author meant "this exact path");
 *  - groups were folded into one by an `applies` flag, so a second `User-agent:` line inherited the
 *    first group's state instead of starting a new group.
 *
 * This module is pure (no clock, no network) so every one of those rules is testable by name.
 */

export interface RobotsGroup {
  agents: string[];
  allow: string[];
  disallow: string[];
}

export interface RobotsRules {
  /** Patterns that permit a path. */
  allow: string[];
  /** Patterns that forbid a path. */
  disallow: string[];
}

/**
 * Parse the file into groups. A `User-agent:` line that follows anything other than another
 * `User-agent:` line starts a new group; consecutive agent lines share one set of rules.
 * Unknown directives (`sitemap`, `crawl-delay`, comments) are ignored, which is what the RFC asks.
 */
export function parseRobotsTxt(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], allow: [], disallow: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === 'disallow') {
      if (value) current.disallow.push(value);
    } else if (key === 'allow') {
      if (value) current.allow.push(value);
    }
  }
  return groups;
}

/**
 * The rules that apply to a crawler whose product token is `product` (e.g. `presencekit`).
 * A group that names the token exactly wins over `User-agent: *`; groups that name other products
 * are invisible. RFC 9309 §2.2.1.
 */
export function robotsRulesFor(groups: RobotsGroup[], product = 'presencekit'): RobotsRules {
  const token = product.toLowerCase();
  const specific = groups.filter((group) =>
    group.agents.some((agent) => agent !== '*' && agent !== '' && token.includes(agent)),
  );
  const chosen = specific.length > 0 ? specific : groups.filter((group) => group.agents.includes('*'));
  const rules: RobotsRules = { allow: [], disallow: [] };
  for (const group of chosen) {
    rules.allow.push(...group.allow);
    rules.disallow.push(...group.disallow);
  }
  return rules;
}

/**
 * One pattern against one path (path + query, per the RFC). `*` matches any sequence, a trailing
 * `$` anchors the end, and everything else is a literal prefix.
 */
export function robotsPatternMatches(pattern: string, target: string): boolean {
  if (!pattern) return false;
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  let source = '';
  for (const character of body) {
    source += character === '*' ? '.*' : character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(target);
}

export interface RobotsVerdict {
  allowed: boolean;
  /** The rule that decided it — `null` when no rule matched. */
  rule: { pattern: string; allow: boolean } | null;
}

/**
 * The decision for one path: the longest matching pattern wins; on a tie the allow wins.
 * RFC 9309 §2.2.2.
 */
export function robotsAllows(rules: RobotsRules, target: string): RobotsVerdict {
  let best: { pattern: string; allow: boolean } | null = null;
  for (const pattern of rules.allow) {
    if (robotsPatternMatches(pattern, target) && (!best || pattern.length > best.pattern.length)) {
      best = { pattern, allow: true };
    }
  }
  for (const pattern of rules.disallow) {
    // Strictly longer only: an equal-length allow already in `best` keeps its permission.
    if (robotsPatternMatches(pattern, target) && (!best || pattern.length > best.pattern.length)) {
      best = { pattern, allow: false };
    }
  }
  return { allowed: best ? best.allow : true, rule: best };
}
