// The Tavily provider (S§5.3: a user-supplied free key). UNTESTED AGAINST THE REAL SERVICE: it is
// built from Tavily's documentation and tested only against a scripted server; no request has been
// sent to api.tavily.com from this code. A live check needs the owner's go-ahead and a key.
//
// Built from https://docs.tavily.com/documentation/api-reference/endpoint/search, read on
// 2026-12-07 (OpenAPI 3.0.3, API version 1.0.0; the page carries no date):
// - `POST https://api.tavily.com/search`, `Authorization: Bearer tvly-…`, a JSON body where only
//   `query` is required.
// - `topic` general|news|finance; `search_depth` basic (1 credit) | advanced (2) | fast | ultra-fast;
//   `max_results` 0-20 (default 10); `auto_parameters` false by default (true may pick advanced, at
//   2 credits); `include_answer`, `include_raw_content`, `include_images` false by default.
// - `country`: a lower-case English country name from a fixed list of 166 ("canada", "united
//   kingdom"), only with topic general, and it boosts rather than filters; `language`: an ISO 639-1
//   code, boosting only.
// - 200: `{query, results: [{title, url, content, score, raw_content, …}], response_time, …}`,
//   `content` being "a short description of the search result".
// - Errors `{"detail": {"error": "…"}}`: 400 bad request, 401 key wrong or missing, 422 validation,
//   429 too many requests (may carry Retry-After in seconds), 432 key or plan limit, 433 pay-as-you-go
//   limit, 434 flex capacity, 500 server error.
import {
  BAD_RESPONSE,
  HTTP_ERROR,
  KEYED_MAX_BYTES,
  KEYED_MAX_RESULTS,
  type KeyedConfig,
  keyedEndpoint,
  keyedFailure,
  QUOTA,
  throttled,
  transportFailure,
  UNAUTHORIZED,
} from './keyed.ts';
import { primaryLanguage } from './normalise.ts';
import { revealSecret } from './secret.ts';
import { parseJson, serviceRequest } from './service.ts';
import type { ProviderHit, SearchProvider } from './types.ts';

export const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const ENGINE = 'tavily';

/**
 * Tavily's `country` enumeration by ISO 3166-1 code (the documented list of 2026-12-07; "congo" is
 * taken as the Republic of the Congo).
 */
const COUNTRY: Readonly<Record<string, string>> = {
  AD: 'andorra',
  AE: 'united arab emirates',
  AF: 'afghanistan',
  AL: 'albania',
  AM: 'armenia',
  AO: 'angola',
  AR: 'argentina',
  AT: 'austria',
  AU: 'australia',
  AZ: 'azerbaijan',
  BA: 'bosnia and herzegovina',
  BB: 'barbados',
  BD: 'bangladesh',
  BE: 'belgium',
  BF: 'burkina faso',
  BG: 'bulgaria',
  BH: 'bahrain',
  BI: 'burundi',
  BJ: 'benin',
  BN: 'brunei',
  BO: 'bolivia',
  BR: 'brazil',
  BS: 'bahamas',
  BT: 'bhutan',
  BW: 'botswana',
  BY: 'belarus',
  BZ: 'belize',
  CA: 'canada',
  CF: 'central african republic',
  CG: 'congo',
  CH: 'switzerland',
  CL: 'chile',
  CM: 'cameroon',
  CN: 'china',
  CO: 'colombia',
  CR: 'costa rica',
  CU: 'cuba',
  CV: 'cape verde',
  CY: 'cyprus',
  CZ: 'czech republic',
  DE: 'germany',
  DJ: 'djibouti',
  DK: 'denmark',
  DO: 'dominican republic',
  DZ: 'algeria',
  EC: 'ecuador',
  EE: 'estonia',
  EG: 'egypt',
  ER: 'eritrea',
  ES: 'spain',
  ET: 'ethiopia',
  FI: 'finland',
  FJ: 'fiji',
  FR: 'france',
  GA: 'gabon',
  GB: 'united kingdom',
  GE: 'georgia',
  GH: 'ghana',
  GM: 'gambia',
  GN: 'guinea',
  GQ: 'equatorial guinea',
  GR: 'greece',
  GT: 'guatemala',
  HN: 'honduras',
  HR: 'croatia',
  HT: 'haiti',
  HU: 'hungary',
  ID: 'indonesia',
  IE: 'ireland',
  IL: 'israel',
  IN: 'india',
  IQ: 'iraq',
  IR: 'iran',
  IS: 'iceland',
  IT: 'italy',
  JM: 'jamaica',
  JO: 'jordan',
  JP: 'japan',
  KE: 'kenya',
  KG: 'kyrgyzstan',
  KH: 'cambodia',
  KM: 'comoros',
  KP: 'north korea',
  KR: 'south korea',
  KW: 'kuwait',
  KZ: 'kazakhstan',
  LB: 'lebanon',
  LI: 'liechtenstein',
  LK: 'sri lanka',
  LR: 'liberia',
  LS: 'lesotho',
  LT: 'lithuania',
  LU: 'luxembourg',
  LV: 'latvia',
  LY: 'libya',
  MA: 'morocco',
  MC: 'monaco',
  MD: 'moldova',
  ME: 'montenegro',
  MG: 'madagascar',
  MK: 'north macedonia',
  ML: 'mali',
  MM: 'myanmar',
  MN: 'mongolia',
  MR: 'mauritania',
  MT: 'malta',
  MU: 'mauritius',
  MV: 'maldives',
  MW: 'malawi',
  MX: 'mexico',
  MY: 'malaysia',
  MZ: 'mozambique',
  NA: 'namibia',
  NE: 'niger',
  NG: 'nigeria',
  NI: 'nicaragua',
  NL: 'netherlands',
  NO: 'norway',
  NP: 'nepal',
  NZ: 'new zealand',
  OM: 'oman',
  PA: 'panama',
  PE: 'peru',
  PG: 'papua new guinea',
  PH: 'philippines',
  PK: 'pakistan',
  PL: 'poland',
  PT: 'portugal',
  PY: 'paraguay',
  QA: 'qatar',
  RO: 'romania',
  RS: 'serbia',
  RU: 'russia',
  RW: 'rwanda',
  SA: 'saudi arabia',
  SD: 'sudan',
  SE: 'sweden',
  SG: 'singapore',
  SI: 'slovenia',
  SK: 'slovakia',
  SN: 'senegal',
  SO: 'somalia',
  SS: 'south sudan',
  SV: 'el salvador',
  SY: 'syria',
  TD: 'chad',
  TG: 'togo',
  TH: 'thailand',
  TJ: 'tajikistan',
  TM: 'turkmenistan',
  TN: 'tunisia',
  TR: 'turkey',
  TT: 'trinidad and tobago',
  TW: 'taiwan',
  TZ: 'tanzania',
  UA: 'ukraine',
  UG: 'uganda',
  US: 'united states',
  UY: 'uruguay',
  UZ: 'uzbekistan',
  VE: 'venezuela',
  VN: 'vietnam',
  YE: 'yemen',
  ZA: 'south africa',
  ZM: 'zambia',
  ZW: 'zimbabwe',
};

/** Tavily's name for a country, or null when its list has none (the request then names none). */
export function tavilyCountry(country: string): string | null {
  return Object.hasOwn(COUNTRY, country) ? (COUNTRY[country] ?? null) : null;
}

/** Tavily as a provider (`tavily`, one engine). Throws a RangeError for an endpoint it cannot use. */
export function createTavilyProvider(config: KeyedConfig): SearchProvider {
  const endpoint = keyedEndpoint(config.endpoint ?? TAVILY_ENDPOINT, 'Tavily', TAVILY_ENDPOINT);
  const { key } = config;
  return {
    id: ENGINE,
    engines: [ENGINE],
    async query(request) {
      const country = tavilyCountry(request.market.country);
      const language = primaryLanguage(request.market.language);
      const body = {
        query: request.query,
        topic: 'general',
        search_depth: 'basic',
        max_results: KEYED_MAX_RESULTS,
        ...(country === null ? {} : { country }),
        ...(/^[a-z]{2}$/.test(language) ? { language } : {}),
        auto_parameters: false,
        include_answer: false,
        include_raw_content: false,
        include_images: false,
      };
      const response = await serviceRequest({
        url: endpoint,
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${revealSecret(key)}`,
        },
        body: JSON.stringify(body),
        deadline: request.deadline,
        signal: request.signal,
        now: request.now,
        maxBytes: KEYED_MAX_BYTES,
      });
      if (response.kind === 'failed') {
        return keyedFailure(ENGINE, transportFailure(response), response.status);
      }
      const status = response.status;
      // 401 is the documented bad key; 403 is taken the same way. 432 to 434 are the documented
      // plan, pay-as-you-go and flex limits; 402 is taken the same way. Each rests the engine an
      // hour (search.ts).
      if (status === 401 || status === 403) return keyedFailure(ENGINE, UNAUTHORIZED, status);
      if (status === 429) return keyedFailure(ENGINE, throttled(response.headers), status);
      if (status === 402 || status === 432 || status === 433 || status === 434) {
        return keyedFailure(ENGINE, QUOTA, status);
      }
      if (status !== 200) return keyedFailure(ENGINE, HTTP_ERROR, status);
      const parsed = parseJson(response.body);
      const results =
        typeof parsed === 'object' && parsed !== null
          ? (parsed as Record<string, unknown>).results
          : undefined;
      if (!Array.isArray(results)) return keyedFailure(ENGINE, BAD_RESPONSE);
      const hits: ProviderHit[] = [];
      for (const r of results) {
        if (typeof r !== 'object' || r === null) continue;
        const { url, title, content } = r as Record<string, unknown>;
        if (typeof url !== 'string') continue;
        hits.push({
          url,
          title: typeof title === 'string' ? title : '',
          snippet: typeof content === 'string' ? content : '',
          engine: ENGINE,
        });
      }
      return {
        ok: true,
        hits,
        engines: [
          { engine: ENGINE, status: hits.length > 0 ? 'answered' : 'empty', hits: hits.length },
        ],
      };
    },
  };
}
