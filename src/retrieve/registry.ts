/**
 * Adaptor registry.
 *
 * An adaptor declares (a) which hosts belong to a source, (b) how to search inside
 * it, and (c) how to extract from it. Every field is documented with its
 * required/optional status and its omitted-behaviour, because reverse-engineering
 * those from one example is where an adaptor author actually loses time.
 *
 * by design: an unregistered host still works. A synthetic adaptor is generated on
 * demand whose only search channel is `site:` — that is what makes the feature
 * zero-configuration rather than a registration chore.
 *
 * by design: TypeScript objects, not a YAML DSL. A DSL needs a schema, a loader, a
 * validator and parse-error reporting; for the current number of adaptors that cost
 * buys nothing over a typed file the compiler already checks. YAML can come back
 * when there are enough third-party adaptors to justify it.
 */

export type ChannelKind = 'native' | 'site_fallback' | 'searxng';

/** Attribute-aware selector: `a@href` reads the attribute, `a` reads text. */
export type FieldSelector = string;

export interface NativeChannel {
  kind: 'native';
  /** Optional; defaults to `{adaptorId}/native#{index}`. */
  name?: string;
  /** Required. `{query}` is percent-encoded per RFC 3986 query-component rules. */
  url: string;
  /** Required. Row container; zero matches means the channel yielded nothing. */
  itemSelector: string;
  /** Required. Relative to the row. */
  urlSelector: FieldSelector;
  /** Required. Relative to the row. */
  titleSelector: FieldSelector;
  /** Optional. Omitted => first 200 chars of the row's text. */
  snippetSelector?: FieldSelector;
  /** Optional. Omitted => the search page's own URL. */
  baseUrlForRelative?: string;
  /** Optional. Some site searches are only available to signed-in users. */
  requiresSession?: boolean;
}

export interface SiteFallbackChannel {
  kind: 'site_fallback';
  name?: string;
  /** Optional. Omitted => `site:<first host>`. */
  operator?: string;
}

export interface SearxngChannel {
  kind: 'searxng';
  name?: string;
  /** A SearXNG engine name, e.g. a custom one added to settings.yml. */
  engine: string;
}

export type SearchChannel = NativeChannel | SiteFallbackChannel | SearxngChannel;

export interface Adaptor {
  schemaVersion: 1;
  id: string;
  /** Must start with `@` and be unique within its layer. */
  label: string;
  hosts: string[];
  /** Omitted => only the implicit `site:` fallback. Tried in declaration order. */
  search?: SearchChannel[];
  transform?: {
    /**
     * Omitted => automatic strategies only.
     * Present => preferred, but falls back to automatic when it selects nothing,
     * and the fallback is recorded in provenance.
     */
    contentSelector?: string;
    /** Applied after contentSelector. */
    remove?: string[];
  };
  acquire?: {
    rps?: number;
    maxConcurrency?: number;
    /** Search endpoints are usually throttled far harder than article pages. */
    searchRps?: number;
  };
  /** Where this adaptor came from, for `af adaptor ls`. */
  source?: 'builtin' | 'user' | 'project' | 'implicit';
}

/** `{query}` and friends. Anything unrecognised is left alone rather than eaten. */
export function expandQueryTemplate(template: string, query: string, extra?: { page?: number; limit?: number }): string {
  return template
    .replace(/\{query\}/g, encodeURIComponent(query))
    .replace(/\{query_plus\}/g, encodeURIComponent(query).replace(/%20/g, '+'))
    .replace(/\{query_raw\}/g, query)
    .replace(/\{page\}/g, String(extra?.page ?? 1))
    .replace(/\{limit\}/g, String(extra?.limit ?? 10));
}

export function channelName(adaptorId: string, ch: SearchChannel, index: number): string {
  if (ch.name) return ch.name;
  return `${adaptorId}/${ch.kind}#${index}`;
}

/** Built-in adaptors. Kept tiny on purpose — one real example beats ten guesses. */
export const BUILTIN_ADAPTORS: Adaptor[] = [
  {
    schemaVersion: 1,
    id: 'meituan',
    label: '@meituan',
    hosts: ['tech.meituan.com'],
    search: [{ kind: 'site_fallback' }],
    acquire: { rps: 0.5, maxConcurrency: 1 },
    source: 'builtin',
  },
];

export class AdaptorRegistry {
  private readonly byId = new Map<string, Adaptor>();

  constructor(adaptors: Adaptor[] = BUILTIN_ADAPTORS) {
    for (const a of adaptors) this.add(a);
  }

  /**
   * Later layers shadow earlier ones by id.
   *
   * by design: uniqueness is scoped to a LAYER, not global. Global uniqueness plus
   * layered override are contradictory — overriding a built-in adaptor with the same
   * label would be rejected, and using a different label would not be an override.
   */
  add(a: Adaptor): void {
    this.byId.set(a.id, a);
  }

  all(): Adaptor[] {
    return [...this.byId.values()];
  }

  byLabel(label: string): Adaptor | null {
    const want = label.startsWith('@') ? label : `@${label}`;
    return this.all().find((a) => a.label === want) ?? null;
  }

  /** Longest host suffix wins; the id breaks a tie so resolution is deterministic. */
  forUrl(url: string): Adaptor {
    let host: string;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return implicitAdaptor('unknown');
    }
    let best: { a: Adaptor; len: number } | null = null;
    for (const a of this.all()) {
      for (const h of a.hosts) {
        const hl = h.toLowerCase();
        if (host === hl || host.endsWith(`.${hl}`)) {
          if (!best || hl.length > best.len || (hl.length === best.len && a.id < best.a.id)) {
            best = { a, len: hl.length };
          }
        }
      }
    }
    return best?.a ?? implicitAdaptor(host);
  }

  /** Validation errors an author would otherwise discover at runtime. */
  static validate(a: Adaptor): string[] {
    const errs: string[] = [];
    if (a.schemaVersion !== 1) errs.push(`schemaVersion must be 1, got ${String(a.schemaVersion)}`);
    if (!a.id) errs.push('id is required');
    if (!a.label.startsWith('@')) errs.push(`label must start with "@" (got ${a.label})`);
    if (!a.hosts || a.hosts.length === 0) errs.push('hosts must be a non-empty array');
    for (const [i, ch] of (a.search ?? []).entries()) {
      if (ch.kind === 'native') {
        if (!ch.url.includes('{query')) errs.push(`search[${i}]: url must contain a {query} placeholder`);
        if (!ch.itemSelector) errs.push(`search[${i}]: itemSelector is required`);
        if (!ch.urlSelector) errs.push(`search[${i}]: urlSelector is required`);
        if (!ch.titleSelector) errs.push(`search[${i}]: titleSelector is required`);
      }
      if (ch.kind === 'searxng' && !ch.engine) errs.push(`search[${i}]: engine is required`);
    }
    return errs;
  }
}

/** The zero-configuration path: any host gets a `site:` channel and nothing else. */
export function implicitAdaptor(host: string): Adaptor {
  return {
    schemaVersion: 1,
    id: `implicit:${host}`,
    label: `@${host}`,
    hosts: [host],
    search: [{ kind: 'site_fallback', operator: `site:${host}` }],
    source: 'implicit',
  };
}
