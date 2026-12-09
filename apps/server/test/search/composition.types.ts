// Point 3 of P2-6a2 at the type level (checked by `tsc` only): the sweep's dependencies, and what
// the runtime hands its jobs, have no slot that could take a web search or a Catalog issuer, so
// neither can be handed to them by mistake.
import type { CatalogSource, CatalogTicketIssuer, WebSearch } from '@agentic-dasher/sources';
import type { RuntimeOptions } from '../../src/runtime.ts';
import type { SweepDeps } from '../../src/sweep/index.ts';

type Expect<T extends true> = T;
type Never<T> = [T] extends [never] ? true : false;

type Forbidden = WebSearch | CatalogTicketIssuer | CatalogSource;
type SlotsOf<T> = { [K in keyof T]-?: Exclude<T[K], undefined> }[keyof T];
type Takes<T> = Extract<SlotsOf<T>, Forbidden> | Extract<Forbidden, SlotsOf<T>>;

export type _SweepHasNoWebSearch = Expect<Never<Takes<SweepDeps>>>;
export type _SweepOptionHasNoWebSearch = Expect<Never<Takes<NonNullable<RuntimeOptions['sweep']>>>>;
type JobContext = Parameters<NonNullable<RuntimeOptions['jobs']>>[0];
export type _JobsGetTheFetcherOnly = Expect<Never<Exclude<keyof JobContext, 'fetcher'>>>;
