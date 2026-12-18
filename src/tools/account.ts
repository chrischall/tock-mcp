import { z } from 'zod';
import {
  McpToolError,
  NO_DATE,
  SessionNotAuthenticatedError,
  briefDate,
  briefLine,
  briefResult,
  briefWindowParams,
  inBriefWindow,
  minifiedResult,
} from '@chrischall/mcp-utils';
import { viewArg, viewResponse } from '../view.js';
import type { McpServer } from '@modelcontextprotocol/server';
import type { TockClient } from '../client.js';
import { parseReservations, parseAccountIdentity, type Reservation } from '../parse.js';
import {
  PATRON_RESERVATION_HISTORY,
  type ReservationSelection,
} from '../graphql-ops.js';
import { foodMeta } from './hints.js';

// The signed-in patron's reservations come from Tock's GraphQL API
// (POST /api/graphql/PatronReservationHistory) — NOT the SSR store, where the
// data is null / lazy-loaded. The bridge fetches with the user's session, so a
// signed-out call surfaces SessionNotAuthenticatedError.

const STATUS_TO_SELECTION: Record<string, ReservationSelection> = {
  upcoming: 'UPCOMING',
  past: 'PAST',
  canceled: 'CANCELED',
  cancelled: 'CANCELED',
};

// `PatronReservationHistory` lags the Reservations tab by minutes, so an
// absence read too soon after booking is not evidence of anything. Below this
// age the tool reports not_found but flags the result as inconclusive.
// (tock-mcp#48: a booking reported "confirmed" off one screenshot never existed;
// the rule written down in #49 only helps if something enforces it.)
const LAG_WINDOW_MINUTES = 5;

/**
 * Fold a venue string for comparison: Unicode-aware (accents folded, letters
 * and digits of any script kept), so "Café" matches "cafe" and an all-Japanese
 * name does not strip to '' (fleet-audit#769).
 */
function foldVenue(s: string | undefined): string {
  return (s ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

// A substring match on fewer characters than this ("bar", "the") is too
// generic to identify a venue; only an exact name/slug match counts then.
const MIN_SUBSTRING_MATCH = 4;

type VenueMatch = 'exact' | 'partial' | null;

/** How a query matches a reservation's venue name or slug. */
function matchVenue(r: { venue?: string; venueSlug?: string }, query: string): VenueMatch {
  const needle = foldVenue(query);
  if (!needle) return null;
  const name = foldVenue(r.venue);
  const slug = foldVenue(r.venueSlug);
  if (needle === name || needle === slug) return 'exact';
  if (needle.length >= MIN_SUBSTRING_MATCH && (name.includes(needle) || slug.includes(needle))) {
    return 'partial';
  }
  return null;
}

/**
 * Venues a too-short query (under MIN_SUBSTRING_MATCH) would have substring-
 * matched before that floor existed. Reported on a not_found so the absence is
 * not mistaken for proof, and the caller can re-run with the full name.
 */
function shortQueryNearMatches(
  rs: Array<{ venue?: string; venueSlug?: string }>,
  query: string
): string[] {
  const needle = foldVenue(query);
  if (!needle || needle.length >= MIN_SUBSTRING_MATCH) return [];
  const hits = rs.filter(
    (r) => foldVenue(r.venue).includes(needle) || foldVenue(r.venueSlug).includes(needle)
  );
  return [...new Set(hits.map((r) => r.venue ?? r.venueSlug ?? ''))].filter(Boolean);
}

/** Distinct venues among candidates, keyed by slug (falling back to name). */
function distinctVenues(rs: Array<{ venue?: string; venueSlug?: string }>): number {
  return new Set(rs.map((r) => r.venueSlug ?? foldVenue(r.venue))).size;
}

/** Tock returns `2026-07-31T17:00:00`; compare on the local date part only. */
function localDate(r: { dateTime?: string }): string | undefined {
  return typeof r.dateTime === 'string' ? r.dateTime.slice(0, 10) : undefined;
}

function matchesDate(r: { dateTime?: string }, date: string): boolean {
  return localDate(r) === date;
}

/**
 * Fetch one page of the patron's purchases. The payload shape is checked here:
 * a null `data`, a renamed field or a changed wrapper must fail loudly, never
 * read as "no reservations" — tock_verify_reservation would otherwise turn a
 * schema drift into a confident "never booked" (chrischall/fleet-audit#265).
 */
async function fetchPurchases(
  client: TockClient,
  selection: ReservationSelection,
  offset: number,
  limit: number
): Promise<{ purchases: unknown[] }> {
  const data = await client.graphql('PatronReservationHistory', PATRON_RESERVATION_HISTORY, {
    offset,
    limit,
    selection,
  });
  if (
    typeof data !== 'object' ||
    data === null ||
    !Array.isArray((data as { purchases?: unknown }).purchases)
  ) {
    throw new McpToolError(
      `Tock PatronReservationHistory (${selection}) returned an unexpected payload with no purchases list.`,
      {
        hint: 'Tock may have changed its reservations API. Check the Reservations tab on exploretock.com directly; do not treat this as "no reservations".',
      }
    );
  }
  return data as { purchases: unknown[] };
}

// tock_verify_reservation and a tock_list_reservations date range page each list until a short page, up to this many
// pages; a list longer than that is reported as truncated, and an absence in
// it is inconclusive (chrischall/fleet-audit#266).
const VERIFY_PAGE_SIZE = 50;

// tock_get_profile reads this many purchases per list looking for one whose
// owner is the account holder (an untransferred purchase).
const PROFILE_PAGE_SIZE = 10;
const VERIFY_MAX_PAGES = 10;

/** Read every page of one selection, up to VERIFY_MAX_PAGES. */
async function fetchAllReservations(
  client: TockClient,
  selection: ReservationSelection
): Promise<{ reservations: ReturnType<typeof parseReservations>; truncated: boolean }> {
  const reservations: ReturnType<typeof parseReservations> = [];
  for (let page = 0; page < VERIFY_MAX_PAGES; page++) {
    const batch = parseReservations(
      await fetchPurchases(client, selection, page * VERIFY_PAGE_SIZE, VERIFY_PAGE_SIZE)
    );
    reservations.push(...batch);
    if (batch.length < VERIFY_PAGE_SIZE) return { reservations, truncated: false };
  }
  return { reservations, truncated: true };
}

type ReservationList = 'upcoming' | 'past' | 'canceled';

/** The reservations of a date range, and what reading them left out. */
interface RangedReservations {
  /** The lists that were read. */
  lists: ReservationList[];
  /** Everything in range, earliest first. */
  inRange: Array<{ reservation: Reservation; list: ReservationList }>;
  /** Open (or explicitly asked for) reservations with no date, per list. */
  undated: Array<{ list: ReservationList; count: number }>;
  /** Lists longer than the page cap, so the range may be incomplete. */
  truncated: ReservationList[];
}

/**
 * The lists a range is answered from. A named status is read alone. Without
 * one it is `upcoming`, plus `past` when the range reaches today or earlier:
 * Monday's dinner is still part of "this week" on Wednesday. Tomorrow in UTC is
 * never before the caller's today, whatever their zone, so this can read `past`
 * needlessly but cannot skip it wrongly.
 */
function listsForRange(status: ReservationList | undefined, start: string | undefined): ReservationList[] {
  if (status) return [status];
  const utcTomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  return start === undefined || start <= utcTomorrow ? ['upcoming', 'past'] : ['upcoming'];
}

/**
 * Read a date range. PatronReservationHistory takes only offset, limit and
 * selection, so each list is paged in full and filtered here, on the local date
 * the brief line prints.
 */
async function fetchRange(
  client: TockClient,
  status: ReservationList | undefined,
  start: string | undefined,
  end: string | undefined
): Promise<RangedReservations> {
  const lists = listsForRange(status, start);
  const read = await Promise.all(
    lists.map(async (list) => ({ list, ...(await fetchAllReservations(client, STATUS_TO_SELECTION[list])) }))
  );
  const inRange = read
    .flatMap(({ list, reservations }) => reservations.map((reservation) => ({ reservation, list })))
    .filter(({ reservation }) => inBriefWindow(localDate(reservation), start, end))
    .sort((a, b) => (a.reservation.dateTime ?? '').localeCompare(b.reservation.dateTime ?? ''));
  const undated = read
    // An undated past purchase is not open, so it is noted only when `past` was asked for.
    .filter(({ list }) => status !== undefined || list === 'upcoming')
    .map(({ list, reservations }) => ({
      list,
      count: reservations.filter((r) => briefDate(localDate(r)) === NO_DATE).length,
    }))
    .filter(({ count }) => count > 0);
  return { lists, inRange, undated, truncated: read.filter((l) => l.truncated).map((l) => l.list) };
}

/** Who writes the brief lines' text: venue and experience names are the restaurants'. */
const BRIEF_WHO_WROTE = 'Venue and experience names are written by the restaurants on Tock.';

/**
 * One reservation as one brief line (`briefLine`, the context-groups
 * contract): `title — <ISO date-time | no date> — <status>`. The title is the
 * venue, then the experience and party size when known; the date is Tock's
 * own zone-less local ISO date-time, kept whole (the time is the point of a
 * dinner reservation, and the gateway reads a zone-less wall clock as its own);
 * the status is the list it was read from, or `cancelled` when Tock marks it
 * cancelled or refunded.
 */
export function reservationBriefLine(r: Reservation, listed: string): string {
  const venue = r.venue ?? r.venueSlug ?? '(unnamed venue)';
  const party = r.partySize ? ` (party of ${r.partySize})` : '';
  const status = r.cancelledOrRefunded === true ? 'cancelled' : listed === 'canceled' ? 'cancelled' : listed;
  return briefLine({
    title: `${venue}${r.experience ? `: ${r.experience}` : ''}${party}`,
    date: r.dateTime,
    status,
  });
}

/**
 * The brief answer: the lines inside the untrusted-data envelope as
 * `data: string[]`, minified. An empty page answers the note `-- none`; a
 * full page (as many rows as asked for) ends with the note `-- more`, since
 * Tock reports no total.
 */
export function reservationsBrief(
  reservations: Reservation[],
  listed: string,
  limit: number
): ReturnType<typeof briefResult> {
  return briefResult(
    reservations.map((r) => reservationBriefLine(r, listed)),
    { whoWrote: BRIEF_WHO_WROTE, more: reservations.length > 0 && reservations.length >= limit }
  );
}

/** The brief answer for a date range: one page of it, and notes for whatever it leaves out. */
function rangeBrief(range: RangedReservations, offset: number, limit: number): ReturnType<typeof briefResult> {
  return briefResult(
    range.inRange.slice(offset, offset + limit).map(({ reservation, list }) => reservationBriefLine(reservation, list)),
    {
      whoWrote: BRIEF_WHO_WROTE,
      header: range.undated.map(
        ({ list, count }) =>
          `${count} ${list} reservation${count === 1 ? '' : 's'} with no date left out of the range`
      ),
      total: range.inRange.length,
      errors: range.truncated.map(
        (list) =>
          `only the first ${VERIFY_PAGE_SIZE * VERIFY_MAX_PAGES} ${list} reservations were read; some in range may be missing`
      ),
    }
  );
}

export function registerAccountTools(
  server: McpServer,
  client: TockClient
): void {
  server.registerTool(
    'tock_list_reservations',
    {
      description:
        "List the signed-in user's Tock reservations (upcoming, past, or canceled) with venue, date/time, party size, and experience. Pass start and/or end (YYYY-MM-DD, inclusive) for the reservations on those days, e.g. tonight or this week. Pass view: \"brief\" for one line per reservation. Requires a browser tab signed in to exploretock.com via the ContextMint Bridge extension.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: foodMeta('whats-on', {
        canonical: true,
        when: { start: 'start', end: 'end' },
        aliases: ['reservations', 'dinner reservations', 'bookings', 'dinner plans', 'where are we eating'],
      }),
      inputSchema: z.object({
        status: z
          .enum(['upcoming', 'past', 'canceled'])
          .optional()
          .describe(
            'Which reservations to list (default upcoming; with start/end, also past when the range reaches today or earlier).'
          ),
        ...briefWindowParams(),
        limit: z.number().int().positive().max(100).optional().describe('Max to return (default 30).'),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Pagination offset (default 0); with start/end, counted within the range.'),
        view: z
          .enum(['full', 'brief'])
          .optional()
          .describe(
            '"full" (default) returns the reservation records as JSON; "brief" returns one line per ' +
              'reservation: venue: experience (party of N) — <ISO date-time or "no date"> — <upcoming|past|cancelled>, ' +
              'inside the untrusted-data envelope as data: string[], with a "-- none" note for an empty page and "-- more" for a full one. ' +
              'With start/end, notes say how many undated reservations were left out and "-- N of M shown" when limit cuts the range.'
          ),
      }),
    },
    async (input) => {
      const { start, end } = input;
      if (start !== undefined || end !== undefined) {
        if (start !== undefined && end !== undefined && end < start) {
          throw new McpToolError(`The range ends (${end}) before it starts (${start}).`, {
            hint: 'Pass start on or before end; both days are included.',
          });
        }
        const range = await fetchRange(client, input.status, start, end);
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 30;
        if (input.view === 'brief') return rangeBrief(range, offset, limit);
        const page = range.inRange.slice(offset, offset + limit);
        return minifiedResult({
          lists: range.lists,
          start,
          end,
          count: page.length,
          total: range.inRange.length,
          undated: range.undated.reduce((n, u) => n + u.count, 0),
          truncated: range.truncated.length > 0,
          reservations: page.map(({ reservation, list }) => ({ ...reservation, list })),
        });
      }
      const selection = STATUS_TO_SELECTION[input.status ?? 'upcoming'];
      const data = await fetchPurchases(
        client,
        selection,
        input.offset ?? 0,
        input.limit ?? 30
      );
      const reservations = parseReservations(data);
      if (input.view === 'brief') {
        return reservationsBrief(reservations, input.status ?? 'upcoming', input.limit ?? 30);
      }
      return minifiedResult({
        status: input.status ?? 'upcoming',
        count: reservations.length,
        reservations,
      });
    }
  );

  server.registerTool(
    'tock_get_profile',
    {
      description:
        "Get the signed-in user's Tock account identity (name, email). Requires a browser tab signed in to exploretock.com via the ContextMint Bridge extension. Derived from your reservation records, so it needs at least one reservation on the account.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: foodMeta('lookup'),
      inputSchema: z.object({
        view: viewArg(),}),
    },
    async ({ view }) => {
      // Tock exposes no standalone profile query; ownerPatron rides on each
      // purchase. Check upcoming first, then past, for an identity to read.
      // Read a page, not one record: transferred purchases are skipped
      // (their owner may be someone else), so the first may not qualify.
      let identity = parseAccountIdentity(
        await fetchPurchases(client, 'UPCOMING', 0, PROFILE_PAGE_SIZE)
      );
      if (!identity) {
        identity = parseAccountIdentity(
          await fetchPurchases(client, 'PAST', 0, PROFILE_PAGE_SIZE)
        );
      }
      if (!identity) {
        // The GraphQL calls above succeed only when signed in (else they raise
        // SessionNotAuthenticatedError), so reaching here means signed-in but
        // with no reservations to read identity from.
        throw new McpToolError(
          'Signed in, but Tock exposes no profile data without at least one reservation on the account.',
          { hint: 'Use tock_list_reservations once you have a reservation, or check the account on exploretock.com.' }
        );
      }
      return viewResponse(view, identity);
    }
  );

  server.registerTool(
    'tock_verify_reservation',
    {
      description:
        "Verify that a Tock reservation actually exists, by re-querying the account's own reservation lists (upcoming, canceled and past) and returning an explicit verdict. Use this after ANY booking attempt — a success screen or screenshot is not proof that a booking landed. Returns verdict `confirmed`, `cancelled` (it existed and was voided), `not_found`, or `ambiguous` (the venue string matched more than one restaurant on that date — re-run with the exact slug). A `not_found` must be reported to the user as \"attempted, unverified\", never as a failure to book and never as a success. Requires a browser tab signed in to exploretock.com via the ContextMint Bridge extension.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: foodMeta('lookup', { aliases: ['did my booking go through', 'confirm reservation'] }),
      inputSchema: z.object({
        venue: z
          .string()
          .min(1)
          .describe(
            'Restaurant name or Tock slug. An exact (case/accent-insensitive) name or slug match wins; ' +
              'otherwise a substring of 4+ characters. A shorter query that only partially matches ' +
              'returns not_found with venueQueryTooShort and nearMatches — re-run with the full name. ' +
              'Prefer the exact slug.'
          ),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
          .describe('The local date the reservation is for (YYYY-MM-DD).'),
        partySize: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('If given, a candidate must also match this party size.'),
        bookedMinutesAgo: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            'Minutes since the booking was attempted. Drives the lag caveat: an absence seen within ' +
              'a few minutes of booking is inconclusive, not proof. Omit if unknown (treated as inconclusive).'
          ),
      }),
    },
    async (input) => {
      // Read every list: an upcoming booking proves success, a canceled one
      // proves it was created then voided, and a past-dated one is still a
      // real booking. Checking only `upcoming` would misreport two of three.
      const selections: ReservationSelection[] = ['UPCOMING', 'CANCELED', 'PAST'];
      const lists = await Promise.all(
        selections.map((selection) => fetchAllReservations(client, selection))
      );
      const [upcoming, canceled, past] = lists.map((l) => l.reservations);
      const truncated = lists.some((l) => l.truncated);
      const searched = { upcoming: upcoming.length, canceled: canceled.length, past: past.length };

      const onDate = [...upcoming, ...canceled, ...past].filter(
        (r) =>
          matchesDate(r, input.date) &&
          (input.partySize === undefined || r.partySize === input.partySize)
      );
      // An exact name/slug match outranks a substring hit at another venue.
      const exact = onDate.filter((r) => matchVenue(r, input.venue) === 'exact');
      const candidates = exact.length
        ? exact
        : onDate.filter((r) => matchVenue(r, input.venue) === 'partial');

      // A partial query that hits two different restaurants on the date must
      // not confirm either: the booking may be at the one the user did not mean.
      if (distinctVenues(candidates) > 1) {
        const venues = [...new Set(candidates.map((r) => r.venue ?? r.venueSlug))];
        return minifiedResult({
          verdict: 'ambiguous',
          match: null,
          candidates,
          searched,
          truncated,
          recheckAdvised: false,
          reportAs: 'attempted, unverified',
          summary:
            `"${input.venue}" matches ${venues.length} different restaurants on ${input.date} ` +
            `(${venues.join(', ')}). Re-run with the exact Tock slug or full venue name. Report as ` +
            `"attempted, unverified" until one venue is confirmed.`,
        });
      }
      // Prefer a live record: a venue can hold both a cancelled and a rebooked
      // reservation for the same date, and the live one is the answer.
      const live = candidates.find((r) => r.cancelledOrRefunded !== true);
      const match = live ?? candidates[0];

      if (match) {
        const cancelled = match.cancelledOrRefunded === true;
        // A live match is conclusive. A cancelled one is only the answer if
        // every list was read in full: a live rebooking for the same date
        // could sit in the unread tail of a truncated list.
        const cancelledButTruncated = cancelled && truncated;
        return minifiedResult({
          verdict: cancelled ? 'cancelled' : 'confirmed',
          match,
          searched,
          truncated,
          recheckAdvised: cancelledButTruncated,
          reportAs: cancelledButTruncated
            ? 'attempted, unverified'
            : cancelled
            ? 'The reservation exists but is cancelled or refunded — it will not be honoured.'
            : 'Confirmed: the reservation is present in the account.',
          summary: cancelledButTruncated
            ? `Found a cancelled or refunded ${input.date} reservation at ${match.venue ?? input.venue}, ` +
              `but this is inconclusive: at least one list is longer than ` +
              `${VERIFY_PAGE_SIZE * VERIFY_MAX_PAGES} records and was not read in full ` +
              `(${searched.upcoming}/${searched.canceled}/${searched.past} checked), so a live rebooking ` +
              `for the same date could be hiding in the unread part. Check the Reservations tab on ` +
              `exploretock.com. Report as "attempted, unverified" — not as booked, and not as cancelled.`
            : cancelled
            ? `Found a ${input.date} reservation at ${match.venue ?? input.venue}, but it is cancelled or refunded.`
            : `Confirmed: ${match.venue ?? input.venue} on ${input.date}${
                match.partySize ? ` for ${match.partySize}` : ''
              } is present in the account.`,
        });
      }

      // Nothing matched. Whether that is proof depends entirely on how long ago
      // the booking was attempted — see LAG_WINDOW_MINUTES.
      const tooSoon =
        input.bookedMinutesAgo === undefined || input.bookedMinutesAgo < LAG_WINDOW_MINUTES;
      // An account with nothing in any list is not proof either: the wrong
      // account may be signed in, or the history did not load.
      const allEmpty = upcoming.length + canceled.length + past.length === 0;
      // A query under MIN_SUBSTRING_MATCH characters only matches exactly, so a
      // venue it merely appears in was skipped — that absence proves nothing.
      const nearMatches = shortQueryNearMatches(onDate, input.venue);
      const tooShort = nearMatches.length > 0;
      return minifiedResult({
        verdict: 'not_found',
        match: null,
        searched,
        truncated,
        recheckAdvised: tooSoon || allEmpty || truncated || tooShort,
        reportAs: 'attempted, unverified',
        ...(tooShort ? { venueQueryTooShort: true, nearMatches } : {}),
        summary: tooShort
          ? `No exact match for "${input.venue}" on ${input.date}, but this is inconclusive: a venue ` +
            `query shorter than ${MIN_SUBSTRING_MATCH} characters only matches a full name or slug, and ` +
            `it appears in ${nearMatches.join(', ')} on that date. Re-run with the full venue name or ` +
            `exact Tock slug. Report as "attempted, unverified" — not as booked, and not as failed.`
          : tooSoon
          ? `No matching reservation yet, but this is inconclusive: the reservations backend lags by ` +
            `minutes, so re-check in ~2 minutes before drawing any conclusion. Report as "attempted, ` +
            `unverified" — not as booked, and not yet as failed.`
          : truncated
          ? `No matching reservation in the first ${VERIFY_PAGE_SIZE * VERIFY_MAX_PAGES} records of each ` +
            `list, but this is inconclusive: at least one list is longer than that and was not read in ` +
            `full (${searched.upcoming}/${searched.canceled}/${searched.past} checked). Check the ` +
            `Reservations tab on exploretock.com. Report as "attempted, unverified" — not as booked, and ` +
            `not as failed.`
          : allEmpty
          ? `No matching reservation, but this is inconclusive: the account's upcoming, canceled and past ` +
            `lists are all empty, which suggests the wrong account is signed in or the history did not ` +
            `load. Check the Reservations tab on exploretock.com and re-check. Report as "attempted, ` +
            `unverified" — not as booked, and not as failed.`
          : `No record of a ${input.date} reservation at "${input.venue}" in the account's upcoming, ` +
            `canceled or past lists (${searched.upcoming}/${searched.canceled}/${searched.past} checked), ` +
            `${input.bookedMinutesAgo} minutes after booking — past the backend lag window. Report as ` +
            `"attempted, unverified": the booking most likely never completed.`,
      });
    }
  );
}


// Re-exported so index.ts / tests can reference the canonical sign-in error.
export { SessionNotAuthenticatedError };
