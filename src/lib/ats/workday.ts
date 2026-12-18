/**
 * Workday ATS scraper
 *
 * ## How it works
 *
 * Workday career sites are hosted on *.myworkdayjobs.com. They expose an
 * undocumented but stable JSON API that this scraper calls directly — no
 * browser automation required.
 *
 * ### Step 1 — URL parsing (`parseWorkdayUrl`)
 * The career page URL is parsed to extract three components needed for all
 * subsequent API calls:
 *   - `host`    — e.g. "posti.wd3.myworkdayjobs.com"
 *   - `company` — the first subdomain segment, e.g. "posti"
 *   - `site`    — the last URL path segment (locale prefix like "fi-FI" is
 *                 skipped), e.g. "external"
 *
 * Recognised facet query params on the career URL (locationCountry,
 * Location_Country, locationRegionStateProvince, workerSubType, jobFamilyGroup)
 * are captured
 * into `appliedFacets` and forwarded to every API request so the server
 * returns only jobs matching those pre-filters (useful for companies whose
 * Workday instance covers multiple countries but we only want one).
 *
 * ### Step 2 — Paginated job listing (`fetchWorkdayJobs`)
 * Endpoint: POST https://{host}/wday/cxs/{company}/{site}/jobs
 * Request body (JSON):
 *   { appliedFacets, limit: 20, offset: <n>, searchText: "" }
 *
 * The server caps `limit` at 20. The first page's `total` lets the remaining
 * pages be fetched concurrently; without it, paging stops at a short page.
 *
 * Fields extracted from each listing object (`WorkdayJobPosting`):
 *   - `title`         — job title string
 *   - `locationsText` — human-readable location string, e.g. "Helsinki, Finland"
 *                       or "3 locations" for multi-location postings
 *   - `externalPath`  — URL path suffix used to construct the job detail URL
 *                       and to call the detail API for multi-location postings
 *
 * The job's public URL is built as:
 *   https://{host}/{locale}/{site}{externalPath}
 *
 * ### Step 3 — Multi-location expansion (`fetchJobLocations`)
 * When `locationsText` matches the pattern "N location(s)" (e.g. "3 locations"),
 * the posting is a multi-location job. Its individual locations are fetched via:
 *   GET https://{host}/wday/cxs/{company}/{site}{externalPath}  (no "/jobs" segment)
 *
 * Fields extracted from the detail response (`jobPostingInfo`):
 *   - `location`            — primary location string
 *   - `additionalLocations` — array of additional location strings
 *
 * Locations are then grouped by country (last comma-separated segment). Cities
 * within the same country are merged into a single `RawJob` with a `cities`
 * array; different countries produce separate `RawJob` entries. This matches
 * the behaviour of the rest of the pipeline where one job can appear in
 * multiple countries.
 *
 * ### Step 4 — Description enrichment (`enrichWorkdayDescriptions`)
 * After jobs are collected, the caller may invoke `enrichWorkdayDescriptions`
 * to attach a description to each job for use in language classification.
 * Only jobs whose titles do not already appear non-English are fetched.
 * Fetches run in a rolling pool of 5 (the next starts as soon as one finishes),
 * and a job listed under several countries is fetched once.
 *
 * For multi-location jobs the detail API was already called in Step 3, so
 * `descriptionText` is already populated — `enrichWorkdayDescriptions` skips
 * those jobs (the filter `!j.descriptionText` excludes them).
 *
 * For single-location jobs two strategies are tried in order:
 *   1. JSON detail API (same endpoint as Step 3) — `jobPostingInfo.jobDescription`
 *      is the full HTML job description; HTML tags are stripped before storing.
 *      This is preferred because it is richer than the og:description snippet.
 *   2. HTML page fallback — if the API returns no `jobDescription`, the public
 *      job page is fetched and the following meta tag is extracted:
 *        <meta name="description"> or <meta property="og:description">
 *
 * The detail API URL is derived from the public job URL by replacing the locale
 * prefix with `/wday/cxs/{company}/`.
 *
 * ### RawJob fields produced
 * | Field           | Source                                                      |
 * |-----------------|-------------------------------------------------------------|
 * | title           | jobPostings[].title (listing API)                           |
 * | location        | jobPostings[].locationsText or detail API location field    |
 * | url             | constructed from host + site + externalPath                 |
 * | cities          | detail API additionalLocations (multi-loc jobs only)        |
 * | descriptionText | detail API jobPostingInfo.jobDescription (HTML, tags stripped), |
 * |                 | or og:description / meta description as fallback            |
 */

import type { RawJob } from './types';
import { curlFetch } from './curl-fetch';
import { titleAppearsNonEnglishExcludingCityNames } from './title-language';
import { isCachedJob, type CachedTitleHashes } from '../outcome-cache';
import { TRACKED_COUNTRY_CODES } from '../tracked-countries';
import {
    lookupCountryFromLocation,
    extractCitiesForCountry,
    isCountryKey,
} from './country-lookup';

// Throttled requests pause the whole host in fetchWithBackoff.
const CONCURRENCY = 5;

/** Like Promise.all over `items`, but with at most `limit` in flight. */
async function mapPool<T, R>(
    items: readonly T[],
    limit: number,
    worker: (item: T) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const run = async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await worker(items[i]);
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, run),
    );
    return results;
}

function extractOgDescription(html: string): string | undefined {
    const m =
        html.match(
            /<meta[^>]+(?:name="description"|property="og:description")[^>]+content="([^"]+)"/i,
        ) ??
        html.match(
            /<meta[^>]+content="([^"]+)"[^>]+(?:name="description"|property="og:description")/i,
        );
    return m?.[1] ? m[1].trim() : undefined;
}

function stripHtml(html: string): string {
    return (
        html
            .replace(/<[^>]+>/g, ' ')
            // Decode named HTML entities that affect language detection (Nordic + common chars).
            // Workday returns job descriptions as HTML inside JSON; entities are not decoded
            // automatically and would otherwise prevent the native-character frequency check.
            .replace(/&auml;/g, 'ä')
            .replace(/&Auml;/g, 'Ä')
            .replace(/&ouml;/g, 'ö')
            .replace(/&Ouml;/g, 'Ö')
            .replace(/&aring;/g, 'å')
            .replace(/&Aring;/g, 'Å')
            .replace(/&oslash;/g, 'ø')
            .replace(/&Oslash;/g, 'Ø')
            .replace(/&aelig;/g, 'æ')
            .replace(/&AElig;/g, 'Æ')
            .replace(/&uuml;/g, 'ü')
            .replace(/&Uuml;/g, 'Ü')
            .replace(/&szlig;/g, 'ß')
            .replace(/&eacute;/g, 'é')
            .replace(/&Eacute;/g, 'É')
            .replace(/&egrave;/g, 'è')
            .replace(/&Egrave;/g, 'È')
            .replace(/&amp;/g, '&')
            .replace(/&nbsp;/g, ' ')
            .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
            .replace(/&#x([0-9a-f]+);/gi, (_, h) =>
                String.fromCharCode(parseInt(h, 16)),
            )
            .replace(/\s+/g, ' ')
            .trim()
    );
}

/**
 * Convert a Workday public job URL to its detail API URL.
 * myworkdayjobs.com: https://abb.wd3.myworkdayjobs.com/en-US/external/job/Foo_R-123
 *                  → https://abb.wd3.myworkdayjobs.com/wday/cxs/abb/external/job/Foo_R-123
 * myworkdaysite.com: https://wd3.myworkdaysite.com/en-US/recruiting/edenpeople/Edenred_Careers/job/Foo_R-123
 *                  → https://wd3.myworkdaysite.com/wday/cxs/edenpeople/Edenred_Careers/job/Foo_R-123
 */
function publicUrlToDetailApiUrl(publicUrl: string): string | null {
    try {
        const parsed = new URL(publicUrl);
        const isWorkdayJobs = parsed.hostname.endsWith('.myworkdayjobs.com');
        const isWorkdaySite = parsed.hostname.endsWith('.myworkdaysite.com');
        if (!isWorkdayJobs && !isWorkdaySite) return null;
        const segments = parsed.pathname.split('/').filter(Boolean);
        let company: string;
        let rest: string;
        if (isWorkdayJobs) {
            company = parsed.hostname.split('.')[0];
            if (segments.length < 2) return null;
            rest = segments.slice(1).join('/');
        } else {
            // Path: /{locale}/recruiting/{company}/{site}/job/...
            company = segments[2] ?? '';
            if (!company || segments.length < 4) return null;
            rest = segments.slice(3).join('/');
        }
        return `https://${parsed.hostname}/wday/cxs/${company}/${rest}`;
    } catch {
        return null;
    }
}

const DESCRIPTION_FETCH_ATTEMPTS = 2;
const DESCRIPTION_RETRY_DELAY_MS = 750;

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

const MAX_BACKOFF_RETRIES = 6;
const BASE_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 60_000;

// Per-host pacing shared by every concurrent worker: once Workday throttles us,
// all requests to that host pause together instead of each retrying on its own
// short timer and re-triggering the limit.
const hostNextSlot = new Map<string, number>();

/** Clears throttle cooldowns (tests). */
export function resetWorkdayThrottle(): void {
    hostNextSlot.clear();
}

async function waitForHostSlot(host: string): Promise<void> {
    const wait = (hostNextSlot.get(host) ?? 0) - Date.now();
    if (wait > 0) await delay(wait);
}

function pauseHost(host: string, ms: number): void {
    hostNextSlot.set(
        host,
        Math.max(hostNextSlot.get(host) ?? 0, Date.now() + ms),
    );
}

export function parseRetryAfterMs(header: string | null): number | null {
    if (!header) return null;
    const asSeconds = Number(header);
    if (!Number.isNaN(asSeconds)) return asSeconds * 1000;
    const asDate = Date.parse(header);
    return Number.isNaN(asDate) ? null : Math.max(0, asDate - Date.now());
}

function backoffMs(attempt: number): number {
    return Math.min(
        BASE_BACKOFF_MS * 2 ** attempt + Math.random() * 500,
        MAX_BACKOFF_MS,
    );
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/**
 * curlFetch() wrapper that retries on 429/502/503/504 and on thrown network errors,
 * with exponential backoff + jitter, honoring a Retry-After header when the
 * server sends one. Workday throttles bursts of concurrent detail-page requests
 * (common for large companies like ABB and Thales with hundreds of postings),
 * and without this the batch loops below would silently lose data for every job
 * that got rate-limited or hit a transient gateway error — callers here
 * (fetchJobLocations) treat any failure as "no location data" and quietly drop
 * the posting into the unresolvable-location bucket instead of retrying.
 */
async function fetchWithBackoff(
    url: string,
    init: RequestInit,
): Promise<Response> {
    const host = new URL(url).host;
    for (let attempt = 0; ; attempt++) {
        await waitForHostSlot(host);
        let res: Response;
        try {
            res = await curlFetch(url, init);
        } catch (e) {
            if (attempt < MAX_BACKOFF_RETRIES) {
                pauseHost(host, backoffMs(attempt));
                continue;
            }
            throw e;
        }
        if (
            RETRYABLE_STATUSES.has(res.status) &&
            attempt < MAX_BACKOFF_RETRIES
        ) {
            const wait = Math.min(
                parseRetryAfterMs(res.headers.get('retry-after')) ??
                    backoffMs(attempt),
                MAX_BACKOFF_MS,
            );
            console.log(
                `[workday] ${res.status} from ${host}, pausing ${Math.round(wait / 1000)}s (retry ${attempt + 1}/${MAX_BACKOFF_RETRIES})`,
            );
            pauseHost(host, wait);
            continue;
        }
        return res;
    }
}

/**
 * Fetches a single job's description and sets it on `job` if found.
 * Returns whether a description was set. Throws on network errors or a
 * failed HTML fallback so the caller can retry — a non-ok JSON API response
 * is not thrown here since falling back to the HTML page is the intended
 * behaviour, not a failure.
 */
async function fetchWorkdayDescriptionOnce(job: RawJob): Promise<boolean> {
    // Prefer the JSON detail API — jobPostingInfo.jobDescription is the
    // full rich description, far more useful for language classification
    // than the short og:description meta tag.
    const apiUrl = publicUrlToDetailApiUrl(job.url!);
    if (apiUrl) {
        const origin = new URL(job.url!).origin;
        const apiRes = await fetchWithBackoff(apiUrl, {
            headers: {
                accept: 'application/json',
                origin,
                referer: `${origin}/`,
                'user-agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            },
        });
        if (apiRes.ok) {
            const data = (await apiRes.json()) as WorkdayJobDetailResponse;
            const info: WorkdayJobDetailInfo =
                data.jobPostingInfo ?? data.jobPosting ?? data;
            if (
                typeof info.jobDescription === 'string' &&
                info.jobDescription
            ) {
                job.descriptionText = stripHtml(info.jobDescription);
                return true;
            }
        }
    }
    // Fall back to scraping og:description from the HTML page.
    const res = await fetchWithBackoff(job.url!, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) {
        throw new Error(`HTML fallback returned ${res.status}`);
    }
    const html = await res.text();
    const desc = extractOgDescription(html);
    if (desc) {
        job.descriptionText = desc;
        return true;
    }
    return false;
}

export async function enrichWorkdayDescriptions(
    jobs: RawJob[],
    skipUrls?: CachedTitleHashes,
): Promise<void> {
    // A job listed under several countries shares one URL: fetch it once.
    const byUrl = new Map<string, RawJob[]>();
    for (const j of jobs) {
        if (
            j.url &&
            !isCachedJob(skipUrls, j.url, j.title) &&
            !titleAppearsNonEnglishExcludingCityNames(j.title) &&
            !j.descriptionText
        ) {
            byUrl.set(j.url, [...(byUrl.get(j.url) ?? []), j]);
        }
    }
    const targets = [...byUrl.values()];
    console.log(
        `[workday] enriching descriptions for ${targets.length}/${jobs.length} jobs`,
    );

    let failures = 0;
    await mapPool(targets, CONCURRENCY, async ([job, ...sameUrl]) => {
        for (
            let attempt = 1;
            attempt <= DESCRIPTION_FETCH_ATTEMPTS;
            attempt++
        ) {
            try {
                await fetchWorkdayDescriptionOnce(job);
                for (const other of sameUrl)
                    other.descriptionText = job.descriptionText;
                return;
            } catch (e) {
                if (attempt < DESCRIPTION_FETCH_ATTEMPTS) {
                    await delay(DESCRIPTION_RETRY_DELAY_MS);
                    continue;
                }
                failures++;
                console.log(
                    `[workday] description fetch failed for ${job.url}: ${e instanceof Error ? e.message : e}`,
                );
            }
        }
    });
    if (failures > 0) {
        console.log(
            `[workday] description fetch failed for ${failures}/${targets.length} jobs after ${DESCRIPTION_FETCH_ATTEMPTS} attempts`,
        );
    }
}

export interface WorkdayUrlParts {
    host: string;
    company: string;
    site: string;
    /** Locale segment from the career page URL, e.g. "en-US", "fi-FI". Used when building public job URLs. */
    locale: string;
    /** Facet filters to include in every API request, e.g. { locationCountry: ['abc123', ...] }. */
    appliedFacets?: Record<string, string[]>;
    /** Extra path segments between locale and site for myworkdaysite.com URLs (e.g. "recruiting/edenpeople"). */
    sitePathPrefix?: string;
}

/**
 * Parse a Workday career page URL into its component parts.
 * e.g. https://posti.wd3.myworkdayjobs.com/fi-FI/external
 *   → { host: 'posti.wd3.myworkdayjobs.com', company: 'posti', site: 'external' }
 *
 * The locale segment (e.g. fi-FI) is captured and returned so public job URLs
 * preserve the original locale rather than defaulting to en-US.
 *
 * Any recognised facet query params (locationCountry, workerSubType, etc.) are captured
 * into appliedFacets and forwarded to every paginated API request, so the server only
 * returns jobs matching those filters (e.g. specific countries).
 */
export function parseWorkdayUrl(url: string): WorkdayUrlParts | null {
    try {
        const parsed = new URL(url);
        const isWorkdayJobs = parsed.hostname.endsWith('.myworkdayjobs.com');
        const isWorkdaySite = parsed.hostname.endsWith('.myworkdaysite.com');
        if (!isWorkdayJobs && !isWorkdaySite) return null;

        const LOCALE_RE = /^[a-z]{2}-[A-Z]{2}$/;
        const segments = parsed.pathname.split('/').filter(Boolean);

        let company: string;
        let locale: string;
        let site: string;
        let sitePathPrefix: string | undefined;

        if (isWorkdayJobs) {
            company = parsed.hostname.split('.')[0];
            locale =
                segments.length >= 2 && LOCALE_RE.test(segments[0])
                    ? segments[0]
                    : 'en-US';
            site = segments[segments.length - 1];
        } else {
            // myworkdaysite.com: wd{N}.myworkdaysite.com/{locale}/recruiting/{company}/{site}
            locale =
                segments.length >= 1 && LOCALE_RE.test(segments[0])
                    ? segments[0]
                    : 'en-US';
            company = segments[2] ?? '';
            site = segments[3] ?? segments[segments.length - 1];
            if (company) sitePathPrefix = `recruiting/${company}`;
        }

        if (!company || !site) return null;

        const FACET_PARAMS = [
            'locationCountry',
            'Location_Country',
            'Country',
            'locationHierarchy1',
            'locationRegionStateProvince',
            'workerSubType',
            'jobFamilyGroup',
        ];
        const appliedFacets: Record<string, string[]> = {};
        for (const param of FACET_PARAMS) {
            const values = parsed.searchParams.getAll(param);
            if (values.length > 0) appliedFacets[param] = values;
        }

        return {
            host: parsed.hostname,
            company,
            site,
            locale,
            ...(sitePathPrefix && { sitePathPrefix }),
            ...(Object.keys(appliedFacets).length > 0 && { appliedFacets }),
        };
    } catch {
        return null;
    }
}

function buildJobUrl(parts: WorkdayUrlParts, externalPath: string): string {
    if (parts.sitePathPrefix) {
        return `https://${parts.host}/${parts.locale}/${parts.sitePathPrefix}/${parts.site}${externalPath}`;
    }
    return `https://${parts.host}/${parts.locale}/${parts.site}${externalPath}`;
}

interface WorkdayJobPosting {
    title: string;
    locationsText?: string;
    externalPath: string;
}

interface WorkdayFacet {
    facetParameter?: string;
    id?: string;
    descriptor?: string;
    values?: WorkdayFacet[];
}

interface WorkdayResponse {
    total?: number;
    jobPostings?: WorkdayJobPosting[];
    facets?: WorkdayFacet[];
}

// Job-detail endpoint. Untrusted external JSON, so leaf fields are `unknown`
// (narrowed at each use); the payload may be the posting itself or wrap it.
interface WorkdayJobDetailInfo {
    jobDescription?: unknown;
    location?: unknown;
    additionalLocations?: unknown;
    country?: { descriptor?: unknown };
}

interface WorkdayJobDetailResponse extends WorkdayJobDetailInfo {
    jobPostingInfo?: WorkdayJobDetailInfo;
    jobPosting?: WorkdayJobDetailInfo;
}

const PAGE_SIZE = 20; // Workday rejects limit > 20
const MULTI_LOC_RE = /^\d+ locations?$|^multiple locations?$/i;

/**
 * Some Workday instances (e.g. SOK) use venue/building names as locationsText
 * (e.g. "SOLO SOKOS HOTEL PIER 4") instead of "City, Country". These are
 * recognisable as entirely uppercase strings with no comma. When detected, we
 * fetch the job detail to get the proper location from jobPostingInfo.location.
 */
function looksLikeVenueName(text: string): boolean {
    if (!text || MULTI_LOC_RE.test(text.trim())) return false;
    return text === text.toUpperCase() && !text.includes(',');
}

/**
 * Extract a clean city name from a Workday location string. Handles:
 *   - Venue/ISO-prefix codes: "DKCPH55 - Copenhagen - Esplanaden 50" → "Copenhagen"
 *   - Detail API format:      "Denmark, Copenhagen, 1098"              → "Copenhagen"
 *   - Standard format:        "Copenhagen, Denmark"                    → "Copenhagen"
 */
function parseCityFromWorkdayLoc(
    loc: string,
    countryCode: string,
): string | undefined {
    // Venue code or ISO prefix: first dash-segment is all uppercase letters+digits → city is second
    const dashParts = loc.split(/\s+-\s+/);
    if (
        dashParts.length >= 2 &&
        /^[A-Z]{2}[A-Z0-9]*$/.test(dashParts[0].trim())
    ) {
        return dashParts[1].trim() || undefined;
    }
    // Try CITY_MAP lookup first (handles "Copenhagen, Denmark" and "Denmark, Copenhagen, 1098")
    const byMap = extractCitiesForCountry(loc, countryCode);
    if (byMap.length > 0) return byMap[0];
    // Fallback for cities not in CITY_MAP: if first comma segment is a country name use second,
    // otherwise use first (e.g. "Great Britain, Maidenhead, SL6 8AA" → "Maidenhead")
    const commaParts = loc
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    if (commaParts.length >= 2 && isCountryKey(commaParts[0]))
        return commaParts[1];
    return commaParts[0] || undefined;
}

/**
 * Fetches the job detail API for a multi-location posting and returns all
 * location strings: the primary `location` plus any `additionalLocations`.
 * Endpoint: GET /wday/cxs/{company}/{site}{externalPath} (no "/jobs" segment).
 */
async function fetchJobLocations(
    host: string,
    company: string,
    site: string,
    externalPath: string,
): Promise<{
    locations: string[];
    description?: string;
    countryDescriptor?: string;
}> {
    const origin = `https://${host}`;
    const url = `${origin}/wday/cxs/${company}/${site}${externalPath}`;
    try {
        const res = await fetchWithBackoff(url, {
            headers: {
                accept: 'application/json',
                origin,
                referer: `${origin}/`,
                'user-agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            },
        });
        if (!res.ok) {
            console.log(
                `[workday] detail fetch ${res.status} for ${externalPath}`,
            );
            return { locations: [] };
        }
        const data = (await res.json()) as WorkdayJobDetailResponse;
        const info: WorkdayJobDetailInfo =
            data.jobPostingInfo ?? data.jobPosting ?? data;
        const primary =
            typeof info.location === 'string' ? info.location : undefined;
        const additional: string[] = Array.isArray(info.additionalLocations)
            ? (info.additionalLocations as unknown[]).filter(
                  (l): l is string => typeof l === 'string',
              )
            : [];
        const locations = [primary, ...additional].filter(
            (l): l is string => l !== undefined && l.length > 0,
        );
        if (locations.length === 0) {
            console.log(
                `[workday] no locations in detail response for ${externalPath} — keys: ${Object.keys(info).join(', ')}`,
            );
        }
        const description =
            typeof info.jobDescription === 'string' && info.jobDescription
                ? stripHtml(info.jobDescription)
                : undefined;
        const countryDescriptor =
            typeof info.country?.descriptor === 'string' &&
            info.country.descriptor
                ? info.country.descriptor
                : undefined;
        return { locations, description, countryDescriptor };
    } catch (e) {
        console.log(`[workday] detail fetch error for ${externalPath}: ${e}`);
        return { locations: [] };
    }
}

async function fetchJobsPage(
    parts: WorkdayUrlParts,
    appliedFacets: Record<string, string[]>,
    offset: number,
    limit = PAGE_SIZE,
): Promise<WorkdayResponse> {
    const endpoint = `https://${parts.host}/wday/cxs/${parts.company}/${parts.site}/jobs`;
    const origin = `https://${parts.host}`;
    const res = await fetchWithBackoff(endpoint, {
        method: 'POST',
        headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            origin: origin,
            referer: `${origin}/`,
            'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
        body: JSON.stringify({
            appliedFacets,
            limit,
            offset,
            searchText: '',
        }),
    });

    if (!res.ok) {
        const body = await res.text();
        throw new Error(
            `Workday API returned ${res.status} for "${parts.company}/${parts.site}": ${body}`,
        );
    }

    return res.json();
}

async function fetchPostings(
    parts: WorkdayUrlParts,
    appliedFacets: Record<string, string[]>,
): Promise<WorkdayJobPosting[]> {
    const postings = await fetchAllPostings(parts, appliedFacets);
    return postings.filter((p) => typeof p.title === 'string' && p.title);
}

async function fetchAllPostings(
    parts: WorkdayUrlParts,
    appliedFacets: Record<string, string[]>,
): Promise<WorkdayJobPosting[]> {
    const first = await fetchJobsPage(parts, appliedFacets, 0);
    const allPostings = [...(first.jobPostings ?? [])];
    if (allPostings.length < PAGE_SIZE) return allPostings;

    if (first.total != null) {
        const offsets: number[] = [];
        for (let o = PAGE_SIZE; o < first.total; o += PAGE_SIZE)
            offsets.push(o);
        const pages = await mapPool(offsets, CONCURRENCY, (o) =>
            fetchJobsPage(parts, appliedFacets, o),
        );
        for (const page of pages) allPostings.push(...(page.jobPostings ?? []));
        return allPostings;
    }

    for (let offset = PAGE_SIZE; ; offset += PAGE_SIZE) {
        const postings =
            (await fetchJobsPage(parts, appliedFacets, offset)).jobPostings ??
            [];
        allPostings.push(...postings);
        if (postings.length < PAGE_SIZE) return allPostings;
    }
}

/** Maps each `locationCountry` facet GUID to its country name, searching nested facet groups. */
function countryFacetNames(facets: WorkdayFacet[] = []): Map<string, string> {
    const names = new Map<string, string>();
    for (const facet of facets) {
        for (const value of facet.values ?? []) {
            if (facet.facetParameter === 'locationCountry' && value.id) {
                names.set(value.id, value.descriptor ?? '');
            }
            for (const [id, name] of countryFacetNames([value])) {
                names.set(id, name);
            }
        }
    }
    return names;
}

/**
 * Tenants whose locationsText and detail locations are internal site codes
 * (e.g. Siemens Healthineers' "MAD MA" = Madrid, "HEL AA" = Helsinki): the
 * trailing pair reads as an ISO code (Morocco), and codes in additionalLocations
 * can't be resolved at all. For these, query one tracked locationCountry facet
 * at a time and tag every posting with that country instead.
 */
const SITE_CODE_TENANTS = new Set(['onehealthineers']);

// The country facet lists postings no detail location names (Dentsu files a
// "Global" location under France), so only the facet is reliable for country.
const FACET_COUNTRY_TENANTS = new Set(['dentsuaegis']);

async function fetchWorkdayJobsPerCountry(
    parts: WorkdayUrlParts,
    keepLocations: boolean,
): Promise<RawJob[]> {
    const { locationCountry: urlCountryIds, ...otherFacets } =
        parts.appliedFacets ?? {};
    // One unfiltered request lists every country with openings, so tracked
    // countries are picked up without hardcoding facet IDs.
    const { facets } = await fetchJobsPage(parts, otherFacets, 0, 1);
    const tracked = [...countryFacetNames(facets)].filter(
        ([id, name]) =>
            (!urlCountryIds?.length || urlCountryIds.includes(id)) &&
            lookupCountryFromLocation(name).some((c) =>
                TRACKED_COUNTRY_CODES.has(c.code),
            ),
    );
    console.log(
        `[workday] ${parts.company}: fetching ${tracked.length} tracked countries`,
    );

    const postingsByCountry = await mapPool(tracked, CONCURRENCY, ([id]) =>
        fetchPostings(parts, { ...otherFacets, locationCountry: [id] }),
    );

    if (!keepLocations) {
        return tracked.flatMap(([, country], i) =>
            postingsByCountry[i].map((posting) => ({
                title: posting.title,
                url: buildJobUrl(parts, posting.externalPath),
                location: country,
                country_code: country,
            })),
        );
    }

    const multiLocPaths = [
        ...new Set(
            postingsByCountry
                .flat()
                .filter((p) =>
                    MULTI_LOC_RE.test((p.locationsText ?? '').trim()),
                )
                .map((p) => p.externalPath),
        ),
    ];
    const details = new Map(
        await mapPool(multiLocPaths, CONCURRENCY, async (path) => {
            const detail = await fetchJobLocations(
                parts.host,
                parts.company,
                parts.site,
                path,
            );
            return [path, detail] as const;
        }),
    );

    return tracked.flatMap(([, country], i) => {
        const code = lookupCountryFromLocation(country)[0].code;
        const inCountry = (loc: string) =>
            lookupCountryFromLocation(loc).some((c) => c.code === code);
        return postingsByCountry[i].map((posting): RawJob => {
            const base = {
                title: posting.title,
                url: buildJobUrl(parts, posting.externalPath),
                country_code: country,
            };
            const detail = details.get(posting.externalPath);
            if (!detail) {
                const loc = posting.locationsText ?? '';
                const city = inCountry(loc)
                    ? parseCityFromWorkdayLoc(loc, code)
                    : undefined;
                return {
                    ...base,
                    location: loc || country,
                    ...(city && { city }),
                };
            }
            const locs = detail.locations.filter(inCountry);
            const cities = [
                ...new Set(
                    locs
                        .map((l) => parseCityFromWorkdayLoc(l, code))
                        .filter((c): c is string => !!c),
                ),
            ];
            return {
                ...base,
                location: locs[0] ?? country,
                ...(cities.length > 0 && { cities }),
                ...(detail.description && {
                    descriptionText: detail.description,
                }),
            };
        });
    });
}

export async function fetchWorkdayJobs(
    parts: WorkdayUrlParts,
): Promise<RawJob[]> {
    if (SITE_CODE_TENANTS.has(parts.company)) {
        return fetchWorkdayJobsPerCountry(parts, false);
    }
    if (FACET_COUNTRY_TENANTS.has(parts.company)) {
        return fetchWorkdayJobsPerCountry(parts, true);
    }
    const allPostings = await fetchPostings(parts, parts.appliedFacets ?? {});

    // Split into single-location, venue-name, multi-location, and unresolvable postings.
    // Unresolvable: locationsText exists but lookupCountryFromLocation can't identify a country.
    // These go through the detail API to extract jobPostingInfo.country.descriptor.
    const allJobs: RawJob[] = [];
    const multiLocQueue: WorkdayJobPosting[] = [];
    const venueQueue: WorkdayJobPosting[] = [];
    const needsCountryDetail: WorkdayJobPosting[] = [];

    for (const posting of allPostings) {
        const jobUrl = buildJobUrl(parts, posting.externalPath);
        const locText = posting.locationsText ?? '';
        const resolvedCountries = lookupCountryFromLocation(locText);
        if (MULTI_LOC_RE.test(locText.trim())) {
            multiLocQueue.push(posting);
        } else if (looksLikeVenueName(locText)) {
            venueQueue.push(posting);
        } else if (locText && resolvedCountries.length === 0) {
            needsCountryDetail.push(posting);
        } else {
            const city =
                resolvedCountries.length > 0
                    ? parseCityFromWorkdayLoc(
                          locText,
                          resolvedCountries[0].code,
                      )
                    : undefined;
            allJobs.push({
                title: posting.title,
                location: posting.locationsText,
                url: jobUrl,
                ...(city && { city }),
            });
        }
    }

    // Resolve venue-name postings by fetching the detail API for the real location.
    if (venueQueue.length > 0) {
        console.log(
            `[workday] resolving locations for ${venueQueue.length} venue-name postings (of ${allPostings.length} total)`,
        );
        const venueJobs = await mapPool(
            venueQueue,
            CONCURRENCY,
            async (posting): Promise<RawJob> => {
                const jobUrl = buildJobUrl(parts, posting.externalPath);
                const { locations, description } = await fetchJobLocations(
                    parts.host,
                    parts.company,
                    parts.site,
                    posting.externalPath,
                );
                // Use the detail location if available; fall back to the original venue string.
                const location = locations[0] ?? posting.locationsText;
                const resolvedForCity = lookupCountryFromLocation(
                    location ?? '',
                );
                const city =
                    resolvedForCity.length > 0
                        ? parseCityFromWorkdayLoc(
                              location ?? '',
                              resolvedForCity[0].code,
                          )
                        : undefined;
                return {
                    title: posting.title,
                    url: jobUrl,
                    location,
                    ...(city && { city }),
                    ...(description && { descriptionText: description }),
                };
            },
        );
        allJobs.push(...venueJobs);
    }

    // Resolve postings whose locationsText couldn't be mapped to a country.
    // The detail API's jobPostingInfo.country.descriptor (e.g. "Denmark") is used as the
    // location fallback, handling cases like "Home office DK" (already caught by the trailing
    // ISO code heuristic) and fully opaque strings like "Distance office".
    if (needsCountryDetail.length > 0) {
        console.log(
            `[workday] resolving country for ${needsCountryDetail.length} unresolvable-location postings (of ${allPostings.length} total)`,
        );
        const detailJobs = await mapPool(
            needsCountryDetail,
            CONCURRENCY,
            async (posting): Promise<RawJob> => {
                const jobUrl = buildJobUrl(parts, posting.externalPath);
                const { locations, countryDescriptor, description } =
                    await fetchJobLocations(
                        parts.host,
                        parts.company,
                        parts.site,
                        posting.externalPath,
                    );
                // Prefer countryDescriptor ("Denmark") for country resolution; fall back to
                // locations[0] (venue code like "DKRJZ51 - Tinglev - ...") which resolves via
                // leading-code detection, then to the original locationsText as last resort.
                const location =
                    countryDescriptor ?? locations[0] ?? posting.locationsText;
                const resolvedForCity = lookupCountryFromLocation(
                    location ?? '',
                );
                const city =
                    locations[0] && resolvedForCity.length > 0
                        ? parseCityFromWorkdayLoc(
                              locations[0],
                              resolvedForCity[0].code,
                          )
                        : undefined;
                return {
                    title: posting.title,
                    url: jobUrl,
                    location,
                    ...(city && { city }),
                    ...(description && {
                        descriptionText: description,
                    }),
                };
            },
        );
        allJobs.push(...detailJobs);
    }

    // Expand multi-location postings by fetching each job's detail page.
    if (multiLocQueue.length > 0) {
        console.log(
            `[workday] expanding ${multiLocQueue.length} multi-location postings (of ${allPostings.length} total)`,
        );
        const expanded = await mapPool(
            multiLocQueue,
            CONCURRENCY,
            async (posting): Promise<RawJob[]> => {
                const jobs: RawJob[] = [];
                const jobUrl = buildJobUrl(parts, posting.externalPath);
                const { locations, description, countryDescriptor } =
                    await fetchJobLocations(
                        parts.host,
                        parts.company,
                        parts.site,
                        posting.externalPath,
                    );
                if (locations.length > 0) {
                    // Group locations by resolved country code so that multiple cities in
                    // the same country become one job entry. Using lookupCountryFromLocation
                    // handles bare city names (e.g. "Espoo", "Turku") correctly — they both
                    // resolve to "FI" and are merged, rather than being treated as separate
                    // groups by the last-comma-segment heuristic.
                    const byCountry = new Map<string, string[]>();
                    const anyResolved = locations.some(
                        (l) => lookupCountryFromLocation(l).length > 0,
                    );
                    // None of the location strings matched CITY_MAP/COUNTRY_MAP (e.g. small
                    // towns not yet catalogued). Fall back to the detail API's
                    // country.descriptor (e.g. "France") — already fetched in this same
                    // call — instead of grouping under a bogus non-country key derived from
                    // the raw city string, which would just get dropped again downstream.
                    const descriptorCountry =
                        !anyResolved && countryDescriptor
                            ? lookupCountryFromLocation(countryDescriptor)
                            : [];
                    for (const loc of locations) {
                        const resolved = lookupCountryFromLocation(loc);
                        if (resolved.length === 0) {
                            // Skip region strings like "Nordic" when other locations in the
                            // same posting resolve to a specific country.
                            if (anyResolved) continue;
                            const groupKey =
                                descriptorCountry.length > 0
                                    ? descriptorCountry[0].code
                                    : (loc
                                          .split(',')
                                          .map((p) => p.trim())
                                          .pop() ?? loc);
                            if (!byCountry.has(groupKey))
                                byCountry.set(groupKey, []);
                            byCountry.get(groupKey)!.push(loc);
                        } else {
                            const groupKey = resolved[0].code;
                            if (!byCountry.has(groupKey))
                                byCountry.set(groupKey, []);
                            byCountry.get(groupKey)!.push(loc);
                        }
                    }
                    for (const [countryKey, locs] of byCountry) {
                        const citySet = new Set<string>();
                        for (const loc of locs) {
                            const city = parseCityFromWorkdayLoc(
                                loc,
                                countryKey,
                            );
                            if (city) citySet.add(city);
                        }
                        // country_code is set whenever resolution came from the descriptor
                        // fallback rather than a real country/city match on locs[0], since
                        // locs[0] itself (an uncatalogued city name) won't re-resolve
                        // downstream in buildScrapeResult otherwise.
                        jobs.push({
                            title: posting.title,
                            url: jobUrl,
                            location: locs[0], // first full string drives country resolution
                            ...(descriptorCountry.length > 0 && {
                                country_code: countryKey,
                            }),
                            ...(citySet.size > 0 && {
                                cities: [...citySet],
                            }),
                            ...(description && {
                                descriptionText: description,
                            }),
                        });
                    }
                } else {
                    // Detail fetch failed — keep the original ambiguous locationsText as fallback.
                    jobs.push({
                        title: posting.title,
                        location: posting.locationsText,
                        url: jobUrl,
                    });
                }
                return jobs;
            },
        );
        allJobs.push(...expanded.flat());
    }

    return allJobs;
}
