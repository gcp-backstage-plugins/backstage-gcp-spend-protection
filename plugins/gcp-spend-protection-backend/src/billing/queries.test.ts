import {
  buildCostQueries,
  buildEnforcementQueries,
  buildGrossServiceQuery,
  MAX_RESULT_ROWS,
  quoteTable,
} from './queries';

describe('quoteTable', () => {
  it('quotes a validated <project>.<dataset>.<table> in backticks', () => {
    expect(
      quoteTable('billing-project.billing_ds.gcp_billing_export_v1_ABC'),
    ).toBe('`billing-project.billing_ds.gcp_billing_export_v1_ABC`');
  });

  it.each([
    'x',
    'a.b',
    'p-roject.d.t`; DROP',
    'proj.ds.t--',
    'Proj.ds.t',
    'proj.ds.t.u',
  ])('refuses %p (identifiers cannot be bound as parameters)', name => {
    expect(() => quoteTable(name)).toThrow('invalid billing export table');
  });
});

describe('buildCostQueries', () => {
  const now = new Date('2026-11-20T10:30:00Z');
  const q = buildCostQueries({
    table: 'billing-project.billing_ds.export_v1',
    now,
    baselineDays: 28,
  });

  it('computes net cost as cost plus the credits (negative amounts), as the official sample queries do', () => {
    for (const sql of [q.daily.sql, q.hourly.sql]) {
      expect(sql).toContain('SUM(cost)');
      expect(sql).toContain('UNNEST(credits)');
    }
  });

  it('filters on usage_start_time with named parameters, never by concatenating values', () => {
    expect(q.daily.sql).toContain('usage_start_time >= @from');
    expect(q.hourly.sql).toContain('usage_start_time >= @from');
    expect(q.daily.sql).not.toContain('2026');
    expect(q.hourly.sql).not.toContain('2026');
  });

  it('reads daily slices from the earlier of the month start and the baseline window (+1 day)', () => {
    // 2026-11-20 minus 29 days = 2026-10-22, earlier than 2026-11-01
    expect(q.daily.params).toEqual({ from: new Date('2026-10-22T07:00:00Z') });
    const early = buildCostQueries({
      table: 'billing-project.ds.t1',
      now: new Date('2026-11-20T00:00:00Z'),
      baselineDays: 7,
    });
    expect(early.daily.params).toEqual({
      from: new Date('2026-11-01T07:00:00Z'),
    });
  });

  it('reads the last 72 complete-or-current hours for the hourly slices', () => {
    expect(q.hourly.params).toEqual({ from: new Date('2026-11-17T10:00:00Z') });
    expect(q.hourly.sql).toContain('TIMESTAMP_TRUNC(usage_start_time, HOUR)');
  });

  it('reads freshness as the latest export_time', () => {
    expect(q.freshness.sql).toContain('MAX(export_time)');
    expect(q.freshness.params).toEqual({
      from: new Date('2026-11-17T10:00:00Z'),
    });
  });
});

describe('buildCostQueries safety caps', () => {
  const q = buildCostQueries({
    table: 'billing-project.billing_ds.export_v1',
    now: new Date('2026-11-20T10:30:00Z'),
    baselineDays: 28,
    maxBytesBilled: 1073741824,
  });

  it('passes billingExport.maxBytesBilled to every query as maximumBytesBilled (decimal string)', () => {
    for (const query of Object.values(q)) {
      expect(query.maximumBytesBilled).toBe('1073741824');
    }
  });

  it('asks for one row more than the limit, so a full result is detected instead of truncated', () => {
    for (const query of Object.values(q)) {
      expect(query.maxRows).toBe(MAX_RESULT_ROWS + 1);
    }
  });
});

describe('buildCostQueries: top services', () => {
  const q = buildCostQueries({
    table: 'billing-project.billing_ds.export_v1',
    now: new Date('2026-11-20T10:30:00Z'),
    baselineDays: 28,
    maxBytesBilled: 1000,
  });

  it('ranks each project’s month-to-date net cost by service.id and keeps the top 3', () => {
    expect(q.services.sql).toContain('service.id AS service_id');
    expect(q.services.sql).toContain(
      'ANY_VALUE(service.description) AS service_description',
    );
    expect(q.services.sql).toContain(
      'ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY net_cost DESC)',
    );
    expect(q.services.sql).toContain('WHERE service_rank <= 3');
    expect(q.services.params).toEqual({
      from: new Date('2026-11-01T07:00:00Z'),
    });
    expect(q.services).toMatchObject({
      maxRows: 100_001,
      maximumBytesBilled: '1000',
    });
  });
});

describe('the month of a cap', () => {
  const table = 'demo-billing-project.billing.export_v1';
  // 03:00 UTC on 1 December is still November in US Pacific time.
  const now = new Date('2026-12-01T03:00:00Z');

  it('sums the spend a cap decides on from midnight Pacific time', () => {
    expect(buildEnforcementQueries({ table, now }).monthToDate.params).toEqual({
      from: new Date('2026-11-01T07:00:00Z'),
    });
    expect(
      buildGrossServiceQuery({ table, now, services: ['AEFD-7695-64FA'] })
        .params,
    ).toEqual({ from: new Date('2026-11-01T07:00:00Z') });
  });
});

describe('the days and the month of the costs', () => {
  const table = 'demo-billing-project.billing.export_v1';

  it.each([
    ['2026-12-01T03:00:00Z', '2026-11-01T07:00:00Z'],
    ['2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z'],
    ['2026-07-01T06:00:00Z', '2026-06-01T07:00:00Z'],
  ])('at %s, month to date starts at %s', (now, from) => {
    const q = buildCostQueries({ table, now: new Date(now), baselineDays: 1 });
    expect(q.services.params).toEqual({ from: new Date(from) });
  });

  it("cuts a day at midnight Pacific time, as Google's reports do", () => {
    const q = buildCostQueries({
      table,
      now: new Date('2026-11-20T03:00:00Z'),
      baselineDays: 29,
    });
    expect(q.daily.sql).toContain(
      "DATE(usage_start_time, 'America/Los_Angeles')",
    );
    // 03:00 UTC on the 20th is the 19th there: 30 days before it, from its midnight.
    expect(q.daily.params).toEqual({ from: new Date('2026-10-20T07:00:00Z') });
  });
});
