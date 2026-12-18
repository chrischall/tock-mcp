import { describe, it, expect } from 'vitest';
import { createTestHarness, parseToolResult, textOf } from '@chrischall/mcp-utils/test';
import { registerAccountTools } from '../src/tools/account.js';
import { stubClient } from './helpers.js';

/** The `start` / `end` range on tock_list_reservations. All venues are invented. */
interface Row {
  id: number;
  business: { name: string; domainName: string };
  ticketDateTime?: string;
  ticketCount: number;
}
interface Call {
  selection: string;
  offset: number;
  limit: number;
}

const row = (id: number, dateTime?: string): Row => ({
  id,
  business: { name: `Venue ${id}`, domainName: `venue-${id}` },
  ticketDateTime: dateTime,
  ticketCount: 2,
});

/** Call the tool against paged lists; returns the result and every upstream call made. */
async function call(args: Record<string, unknown>, lists: Record<string, Row[]>) {
  const calls: Call[] = [];
  const client = stubClient({
    graphql: {
      PatronReservationHistory: (v: Record<string, unknown>) => {
        const c = v as unknown as Call;
        calls.push({ ...c });
        return { purchases: (lists[c.selection] ?? []).slice(c.offset, c.offset + c.limit) };
      },
    },
  });
  const h = await createTestHarness((s) => registerAccountTools(s, client));
  try {
    return { res: await h.callTool('tock_list_reservations', args), calls };
  } finally {
    await h.close();
  }
}

async function brief(args: Record<string, unknown>, lists: Record<string, Row[]>) {
  const { res, calls } = await call({ ...args, view: 'brief' }, lists);
  return { lines: (JSON.parse(textOf(res)) as { data: string[] }).data, calls };
}

const line = (id: number, dateTime: string, status: string) =>
  `Venue ${id} (party of 2) — ${dateTime} — ${status}`;

// Far-future days, so no test depends on the clock.
const UPCOMING = [
  row(1, '2999-08-09T23:59:00'),
  row(2, '2999-08-10T00:00:00'),
  row(3, '2999-08-11T19:00:00'),
  row(4, '2999-08-12T23:30:00'),
  row(5, '2999-08-13T00:00:00'),
];

describe('tock_list_reservations date range', () => {
  it('keeps the reservations in range, both ends inclusive, whatever the time of day', async () => {
    const { lines } = await brief({ start: '2999-08-10', end: '2999-08-12' }, { UPCOMING });
    expect(lines).toEqual([
      line(2, '2999-08-10T00:00:00', 'upcoming'),
      line(3, '2999-08-11T19:00:00', 'upcoming'),
      line(4, '2999-08-12T23:30:00', 'upcoming'),
    ]);
  });

  it('answers one day when both ends are the same', async () => {
    const { lines } = await brief({ start: '2999-08-12', end: '2999-08-12' }, { UPCOMING });
    expect(lines).toEqual([line(4, '2999-08-12T23:30:00', 'upcoming')]);
  });

  it('leaves an omitted end open', async () => {
    expect((await brief({ start: '2999-08-12' }, { UPCOMING })).lines).toHaveLength(2);
    expect((await brief({ end: '2999-08-10' }, { UPCOMING })).lines).toHaveLength(2);
  });

  it('answers "-- none" when nothing is in range', async () => {
    expect((await brief({ start: '2999-09-01', end: '2999-09-02' }, { UPCOMING })).lines).toEqual(['-- none']);
  });

  it('counts undated upcoming reservations in one note instead of dropping them', async () => {
    const one = await brief({ start: '2999-08-11', end: '2999-08-11' }, { UPCOMING: [...UPCOMING, row(6)] });
    expect(one.lines).toEqual([
      '-- 1 upcoming reservation with no date left out of the range',
      line(3, '2999-08-11T19:00:00', 'upcoming'),
    ]);
    const two = await brief({ start: '2999-09-01' }, { UPCOMING: [row(6), row(7)] });
    expect(two.lines).toEqual(['-- 2 upcoming reservations with no date left out of the range', '-- none']);
  });

  it('pages past the first page to find the range', async () => {
    const many = Array.from({ length: 50 }, (_, i) => row(100 + i, '2999-01-01T18:00:00'));
    const { lines, calls } = await brief(
      { start: '2999-08-11', end: '2999-08-11' },
      { UPCOMING: [...many, ...UPCOMING] }
    );
    expect(lines).toEqual([line(3, '2999-08-11T19:00:00', 'upcoming')]);
    expect(calls.map((c) => c.offset)).toEqual([0, 50]);
  });

  it('says "-- N of M shown" when limit cuts the range, earliest first; offset pages within it', async () => {
    const args = { start: '2999-08-10', end: '2999-08-12', limit: 2 };
    const reversed = { UPCOMING: [...UPCOMING].reverse() };
    expect((await brief(args, reversed)).lines).toEqual([
      line(2, '2999-08-10T00:00:00', 'upcoming'),
      line(3, '2999-08-11T19:00:00', 'upcoming'),
      '-- 2 of 3 shown',
    ]);
    expect((await brief({ ...args, offset: 2 }, reversed)).lines).toEqual([
      line(4, '2999-08-12T23:30:00', 'upcoming'),
      '-- 1 of 3 shown',
    ]);
  });

  it('never answers "-- none" off a list too long to read in full', async () => {
    const many = Array.from({ length: 501 }, (_, i) => row(i, '2999-01-01T18:00:00'));
    const { lines, calls } = await brief({ start: '2999-08-11' }, { UPCOMING: many });
    expect(calls).toHaveLength(10);
    expect(lines).toEqual(['-- error: only the first 500 upcoming reservations were read; some in range may be missing']);
  });

  it('reads the past list too when the range reaches today or earlier and no status was asked for', async () => {
    const lists = { UPCOMING: [row(1, '2000-05-03T19:00:00'), row(8)], PAST: [row(2, '2000-05-02T19:00:00'), row(9)] };
    const { lines, calls } = await brief({ start: '2000-05-01', end: '2000-05-07' }, lists);
    expect(calls.map((c) => c.selection).sort()).toEqual(['PAST', 'UPCOMING']);
    expect(lines).toEqual([
      '-- 1 upcoming reservation with no date left out of the range',
      line(2, '2000-05-02T19:00:00', 'past'),
      line(1, '2000-05-03T19:00:00', 'upcoming'),
    ]);
    const open = await brief({ end: '2999-01-01' }, lists);
    expect(open.calls.map((c) => c.selection).sort()).toEqual(['PAST', 'UPCOMING']);
  });

  it('does not read the past list for a wholly future range, or when a status is named', async () => {
    const future = await brief({ start: '2999-08-10' }, { UPCOMING });
    expect(future.calls.map((c) => c.selection)).toEqual(['UPCOMING']);
    const named = await brief({ status: 'past', start: '2000-05-01' }, { PAST: [row(2, '2000-05-02T19:00:00'), row(3)] });
    expect(named.calls.map((c) => c.selection)).toEqual(['PAST']);
    expect(named.lines).toEqual([
      '-- 1 past reservation with no date left out of the range',
      line(2, '2000-05-02T19:00:00', 'past'),
    ]);
  });

  it('applies the range to the full view as well, with the same counts', async () => {
    const { res } = await call({ start: '2999-08-10', end: '2999-08-12', limit: 1 }, { UPCOMING: [...UPCOMING, row(6)] });
    expect(parseToolResult(res)).toMatchObject({
      lists: ['upcoming'],
      start: '2999-08-10',
      end: '2999-08-12',
      count: 1,
      total: 3,
      undated: 1,
      truncated: false,
      reservations: [{ id: 2, dateTime: '2999-08-10T00:00:00', list: 'upcoming' }],
    });
  });

  it('refuses a range that ends before it starts, and a date that is not YYYY-MM-DD', async () => {
    const inverted = await call({ start: '2999-08-12', end: '2999-08-10' }, { UPCOMING });
    expect(inverted.res.isError).toBe(true);
    expect(inverted.calls).toEqual([]);
    const bad = await call({ start: 'tomorrow' }, { UPCOMING }).then((r) => r.res.isError, () => true);
    expect(bad).toBe(true);
  });

  it('is unchanged without dates: one upstream page, as asked, undated items in place', async () => {
    const lists = { UPCOMING: [row(6), ...[...UPCOMING].reverse()] };
    const plain = await call({}, lists);
    expect(plain.calls).toEqual([{ selection: 'UPCOMING', offset: 0, limit: 30 }]);
    const body = parseToolResult<{ reservations: { id: number }[] }>(plain.res);
    expect(Object.keys(body)).toEqual(['status', 'count', 'reservations']);
    expect(body.reservations.map((r) => r.id)).toEqual([6, 5, 4, 3, 2, 1]);

    const paged = await brief({ limit: 2, offset: 1 }, lists);
    expect(paged.calls).toEqual([{ selection: 'UPCOMING', offset: 1, limit: 2 }]);
    expect(paged.lines).toEqual([
      line(5, '2999-08-13T00:00:00', 'upcoming'),
      line(4, '2999-08-12T23:30:00', 'upcoming'),
      '-- more',
    ]);
  });
});
