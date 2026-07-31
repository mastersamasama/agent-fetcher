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

export type ChannelKind = 'native' | 'json_api' | 'site_fallback' | 'searxng';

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

/**
 * A JSON endpoint rather than an HTML search page.
 *
 * WHY THIS EXISTS as a separate kind: `native` addresses rows with CSS selectors, which
 * cannot address a JSON document at all. Measured on api.ossinsight.io — the site is a
 * Docusaurus shell whose analyse pages hold no numbers (3685 chars of CSS after stripping
 * script), so scraping the page yields nothing while the API it calls yields exactly the
 * ranked data. For any site built this way the API is not an optimisation, it is the only
 * channel that works.
 *
 * by design: `urlTemplate` interpolates ROW FIELDS, because a JSON API characteristically
 * returns identifiers rather than links — the OSSInsight collection returns
 * `repo_name: "apache/dolphinscheduler"` and the caller has to know that becomes a GitHub
 * URL. A `urlField` alone would have made the whole channel kind unusable here.
 */
export interface JsonApiChannel {
  kind: 'json_api';
  name?: string;
  /** Required. `{query}` is percent-encoded, as in NativeChannel. */
  url: string;
  /**
   * Required. Dotted path to the row array, e.g. `data.rows`. Numeric segments index
   * arrays. A path that resolves to a non-array means the channel yielded nothing —
   * reported, not thrown, because an API changing shape must not take down the chain.
   */
  itemsPath: string;
  /** Required. `{field}` placeholders are replaced from the row. */
  urlTemplate: string;
  /** Required. `{field}` placeholders are replaced from the row. */
  titleTemplate: string;
  /** Optional. Omitted => a compact rendering of the row's remaining scalar fields. */
  snippetTemplate?: string;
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

export type SearchChannel = NativeChannel | JsonApiChannel | SiteFallbackChannel | SearxngChannel;

export interface Adaptor {
  schemaVersion: 1;
  id: string;
  /** Must start with `@` and be unique within its layer. */
  label: string;
  hosts: string[];
  /**
   * One line saying what this source IS and what it is good for.
   *
   * by design: written for an AGENT deciding whether to search here, not for a catalogue.
   * "Chinese video platform; use for tech talks and tutorials in Mandarin" tells a model
   * something it can act on; "Bilibili" tells it nothing it could not read off the label.
   * `af adaptor ls` and the search output both surface it, so the decision of WHICH source
   * to use can be made without fetching anything.
   */
  description?: string;
  /**
   * What this source can be READ as, beyond a web page.
   *
   * by design: a declaration rather than an inference. Media detection normally comes from
   * yt-dlp's own extractor table (see read/capability.ts), which is right for the ~1750
   * sites it knows. This exists for the two cases that table cannot answer: a site it does
   * not know yet, and a site where it WOULD match but the operator wants the article
   * instead — `media: false` is a statement, not an absence.
   */
  reads?: {
    media?: boolean;
    /** Subtitle languages to prefer for this source, most wanted first. */
    langs?: string[];
  };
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
    description: 'Meituan engineering blog: long-form Chinese posts on recommendation systems, distributed infrastructure and ML in production.',
    hosts: ['tech.meituan.com'],
    search: [{ kind: 'site_fallback' }],
    acquire: { rps: 0.5, maxConcurrency: 1 },
    source: 'builtin',
  },
  {
    /**
     * OSSInsight — the second built-in, and here because it is the case the first one
     * cannot represent: a client-rendered site whose content is only reachable through
     * its API. See JsonApiChannel.
     *
     * The endpoints below were found by probing, not from documentation
     * (`spike/probe-ossinsight.mjs` reproduces it). Several plausible ones answer
     * `500 {"message":"Request failed with status code 404"}` — a 500 carrying a 404, so
     * a status-only check reads it as a server fault and retries something that will
     * never work.
     */
    schemaVersion: 1,
    id: 'ossinsight',
    label: '@ossinsight',
    description: 'GitHub repository analytics: star counts and growth, curated collections by topic, and per-repo metrics. Use to compare the popularity of open-source projects.',
    hosts: ['ossinsight.io', 'api.ossinsight.io'],
    search: [
      {
        kind: 'json_api',
        name: 'ossinsight/collections',
        // The collection list is the entry point: it maps a topic name a human would use
        // ("Workflow Scheduler") to the id every other endpoint needs.
        url: 'https://api.ossinsight.io/v1/collections/',
        itemsPath: 'data.rows',
        urlTemplate: 'https://ossinsight.io/collections/{name}',
        titleTemplate: '{name}',
        snippetTemplate: 'OSSInsight collection id {id}',
      },
    ],
    // Deliberately gentle: a free community API with no key, and nothing here is urgent.
    acquire: { rps: 1, maxConcurrency: 2, searchRps: 0.5 },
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
    if (a.description !== undefined && a.description.trim().length < 20) {
      // A one-word description crowds out the honest "no description" signal while telling
      // a reader nothing, so it is rejected rather than accepted as a gesture.
      errs.push('description must be at least 20 characters, or omitted entirely');
    }
    for (const [i, ch] of (a.search ?? []).entries()) {
      if (ch.kind === 'native') {
        if (!ch.url.includes('{query')) errs.push(`search[${i}]: url must contain a {query} placeholder`);
        if (!ch.itemSelector) errs.push(`search[${i}]: itemSelector is required`);
        if (!ch.urlSelector) errs.push(`search[${i}]: urlSelector is required`);
        if (!ch.titleSelector) errs.push(`search[${i}]: titleSelector is required`);
      }
      if (ch.kind === 'json_api') {
        // by design: NO {query} requirement here, unlike `native`. A json_api channel is
        // often a fixed listing endpoint that a caller then filters — the OSSInsight
        // collection list is exactly that — and demanding a placeholder would have
        // rejected the very adaptor this kind was added for.
        if (!ch.url) errs.push(`search[${i}]: url is required`);
        if (!ch.itemsPath) errs.push(`search[${i}]: itemsPath is required`);
        if (!ch.urlTemplate) errs.push(`search[${i}]: urlTemplate is required`);
        if (!ch.titleTemplate) errs.push(`search[${i}]: titleTemplate is required`);
        if (ch.urlTemplate && !/\{[A-Za-z_]/.test(ch.urlTemplate) && (a.search ?? []).length > 0) {
          // A urlTemplate with no field yields the SAME url for every row, so every
          // result dedups down to one. Caught here because the symptom (one result from a
          // 138-row response) looks like an API problem.
          errs.push(`search[${i}]: urlTemplate has no {field} placeholder, so every row would share one url`);
        }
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
    // Said plainly rather than left blank: a reader must be able to tell a source someone
    // described from one af invented on the spot.
    description: `Unregistered host — searched with a site:${host} query. No native search channel is configured.`,
    hosts: [host],
    search: [{ kind: 'site_fallback', operator: `site:${host}` }],
    source: 'implicit',
  };
}
