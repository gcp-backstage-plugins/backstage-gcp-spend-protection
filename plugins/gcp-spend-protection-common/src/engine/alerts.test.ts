import {
  acknowledgeAlert,
  AlertSignal,
  alertDedupKey,
  applySignal,
  budgetNotificationToSignals,
  budgetSeverity,
  parseBudgetNotification,
  resolveIfStale,
  SpendAlert,
} from './alerts';

const t0 = new Date('2026-11-10T08:00:00Z');
const hours = (h: number) => new Date(t0.getTime() + h * 3_600_000);

const budget90: AlertSignal = {
  projectId: 'demo-project-001',
  signalType: 'BUDGET',
  severity: 'WARNING',
  periodKey: '2026-11',
  thresholdPct: 90,
  basis: 'ACTUAL',
  currentCost: 910,
  observedAt: t0,
};

const create = (signal: AlertSignal = budget90): SpendAlert => {
  const r = applySignal(undefined, signal);
  if (r.action !== 'create') throw new Error('expected create');
  return r.alert;
};

describe('alertDedupKey', () => {
  it('is project + signal + period (+ basis and threshold for budgets)', () => {
    expect(alertDedupKey(budget90)).toBe(
      'demo-project-001|BUDGET|2026-11|ACTUAL:90',
    );
    expect(
      alertDedupKey({
        ...budget90,
        signalType: 'GROWTH',
        thresholdPct: undefined,
        basis: undefined,
      }),
    ).toBe('demo-project-001|GROWTH|2026-11');
  });

  it('separates a forecast crossing from an actual one', () => {
    expect(alertDedupKey({ ...budget90, basis: 'FORECAST' })).not.toBe(
      alertDedupKey(budget90),
    );
  });
});

describe('applySignal', () => {
  it('creates an OPEN alert with one occurrence', () => {
    const a = create();
    expect(a).toMatchObject({
      status: 'OPEN',
      occurrences: 1,
      severity: 'WARNING',
      currentCost: 910,
      openedAt: t0,
      lastSignalAt: t0,
      dedupKey: alertDedupKey(budget90),
    });
  });

  it('counts repeated ticks on one alert (Pub/Sub sends several a day)', () => {
    let a = create();
    for (let i = 1; i <= 5; i++) {
      const r = applySignal(a, {
        ...budget90,
        currentCost: 910 + i,
        observedAt: hours(i),
      });
      expect(r.action).toBe('update');
      a = r.alert;
    }
    expect(a.occurrences).toBe(6);
    expect(a.currentCost).toBe(915);
    expect(a.lastSignalAt).toEqual(hours(5));
    expect(a.status).toBe('OPEN');
  });

  it('keeps the highest severity on an OPEN alert', () => {
    const growth: AlertSignal = {
      ...budget90,
      signalType: 'GROWTH',
      severity: 'CRITICAL',
      thresholdPct: undefined,
      basis: undefined,
    };
    const a = create(growth);
    const r = applySignal(a, {
      ...growth,
      severity: 'WARNING',
      observedAt: hours(1),
    });
    expect(r.alert.severity).toBe('CRITICAL');
    const up = applySignal(create({ ...growth, severity: 'INFO' }), {
      ...growth,
      severity: 'CRITICAL',
      observedAt: hours(1),
    });
    expect(up.alert.severity).toBe('CRITICAL');
  });

  it('never reopens an ACKNOWLEDGED alert on repeat ticks; records an escalation', () => {
    const growth: AlertSignal = {
      ...budget90,
      signalType: 'GROWTH',
      severity: 'WARNING',
      thresholdPct: undefined,
      basis: undefined,
    };
    const acked = acknowledgeAlert(
      create(growth),
      'finops@example.com',
      'looking',
      hours(1),
    );
    if (!acked.ok) throw new Error('ack failed');
    const r = applySignal(acked.alert, {
      ...growth,
      severity: 'CRITICAL',
      observedAt: hours(2),
    });
    expect(r.action).toBe('update');
    expect(r.alert.status).toBe('ACKNOWLEDGED');
    expect(r.alert.occurrences).toBe(2);
    expect(r.alert.severity).toBe('WARNING');
    expect(r.alert.details.escalatedAfterAck).toBe('CRITICAL');
  });

  it('opens a NEW alert after RESOLVED, leaving the old one untouched', () => {
    const a = create();
    const resolved = resolveIfStale(a, hours(48), '2026-11', 48);
    expect(resolved.resolved).toBe(true);
    const r = applySignal(resolved.alert, {
      ...budget90,
      observedAt: hours(50),
    });
    expect(r.action).toBe('create');
    expect(r.alert.status).toBe('OPEN');
    expect(r.alert.occurrences).toBe(1);
    expect(resolved.alert.status).toBe('RESOLVED');
  });

  it('refuses a signal whose key differs from the alert', () => {
    expect(() =>
      applySignal(create(), { ...budget90, thresholdPct: 100 }),
    ).toThrow('dedup key mismatch');
  });
});

describe('acknowledgeAlert', () => {
  it('requires a non-empty note', () => {
    expect(
      acknowledgeAlert(create(), 'finops@example.com', '   ', hours(1)),
    ).toEqual({
      ok: false,
      error: 'note_required',
    });
  });

  it('moves OPEN to ACKNOWLEDGED with actor, trimmed note and time', () => {
    const r = acknowledgeAlert(
      create(),
      'FinOps@Example.com',
      ' on it ',
      hours(1),
    );
    expect(r).toMatchObject({
      ok: true,
      alert: {
        status: 'ACKNOWLEDGED',
        ackedBy: 'finops@example.com',
        ackedNote: 'on it',
        acknowledgedAt: hours(1),
      },
    });
  });

  it('refuses a second acknowledgement and an acknowledgement after RESOLVED', () => {
    const r = acknowledgeAlert(create(), 'a@example.com', 'x', hours(1));
    if (!r.ok) throw new Error();
    expect(acknowledgeAlert(r.alert, 'a@example.com', 'x', hours(2))).toEqual({
      ok: false,
      error: 'invalid_transition',
    });
    const res = resolveIfStale(create(), hours(49), '2026-11', 48).alert;
    expect(acknowledgeAlert(res, 'a@example.com', 'x', hours(50))).toEqual({
      ok: false,
      error: 'invalid_transition',
    });
  });
});

describe('resolveIfStale', () => {
  it('resolves on a new billing period', () => {
    const r = resolveIfStale(create(), hours(1), '2026-12', 48);
    expect(r).toMatchObject({
      resolved: true,
      alert: {
        status: 'RESOLVED',
        resolution: 'new_period',
        resolvedAt: hours(1),
      },
    });
  });

  it('resolves after exactly 48 h without signal, not at 47h59', () => {
    expect(
      resolveIfStale(
        create(),
        new Date(hours(48).getTime() - 60_000),
        '2026-11',
        48,
      ).resolved,
    ).toBe(false);
    expect(resolveIfStale(create(), hours(48), '2026-11', 48)).toMatchObject({
      resolved: true,
      alert: { resolution: 'quiet' },
    });
  });

  it('resolves an ACKNOWLEDGED alert too, and leaves a RESOLVED one as it is', () => {
    const acked = acknowledgeAlert(create(), 'a@example.com', 'x', hours(1));
    if (!acked.ok) throw new Error();
    expect(resolveIfStale(acked.alert, hours(60), '2026-11', 48).resolved).toBe(
      true,
    );
    const done = resolveIfStale(create(), hours(60), '2026-11', 48).alert;
    expect(resolveIfStale(done, hours(90), '2026-12', 48)).toEqual({
      resolved: false,
      alert: done,
    });
  });
});

describe('budgetSeverity', () => {
  it.each([
    [150, 'ACTUAL', 'CRITICAL'],
    [100, 'ACTUAL', 'CRITICAL'],
    [90, 'ACTUAL', 'WARNING'],
    [50, 'ACTUAL', 'INFO'],
    [100, 'FORECAST', 'WARNING'],
  ] as const)('%p %% %s -> %s', (pct, basis, sev) => {
    expect(budgetSeverity(pct, basis)).toBe(sev);
  });
});

describe('parseBudgetNotification and budgetNotificationToSignals', () => {
  const data = {
    budgetDisplayName: 'spend-protection demo-project-001',
    costAmount: 140.321,
    costIntervalStart: '2026-11-01T07:00:00Z',
    budgetAmount: 152.557,
    budgetAmountType: 'SPECIFIED_AMOUNT',
    alertThresholdExceeded: 0.9,
    forecastThresholdExceeded: 1.0,
    currencyCode: 'EUR',
  };
  const attributes = {
    billingAccountId: '<billing-account-id>',
    budgetId: 'b-123',
    schemaVersion: '1.0',
  };

  it('parses the documented fields and attributes', () => {
    const r = parseBudgetNotification(data, attributes);
    expect(r).toMatchObject({
      ok: true,
      value: {
        budgetId: 'b-123',
        costAmount: 140.321,
        alertThresholdExceeded: 0.9,
      },
    });
  });

  it('rejects a payload without costAmount or without budgetId', () => {
    const { costAmount: _c, ...noCost } = data;
    expect(parseBudgetNotification(noCost, attributes).ok).toBe(false);
    expect(parseBudgetNotification(data, { schemaVersion: '1.0' }).ok).toBe(
      false,
    );
  });

  it('accepts unknown extra fields (forward compatible)', () => {
    expect(
      parseBudgetNotification({ ...data, newField: 1 }, attributes).ok,
    ).toBe(true);
  });

  it('turns crossings into an ACTUAL and a FORECAST signal, period from costIntervalStart in UTC', () => {
    const r = parseBudgetNotification(data, attributes);
    if (!r.ok) throw new Error();
    const signals = budgetNotificationToSignals(
      r.value,
      'demo-project-001',
      t0,
    );
    expect(signals).toEqual([
      expect.objectContaining({
        basis: 'ACTUAL',
        thresholdPct: 90,
        severity: 'WARNING',
        periodKey: '2026-11',
        currentCost: 140.321,
      }),
      expect.objectContaining({
        basis: 'FORECAST',
        thresholdPct: 100,
        severity: 'WARNING',
      }),
    ]);
  });

  it('gives no signal when no threshold is exceeded (key absent)', () => {
    const {
      alertThresholdExceeded: _a,
      forecastThresholdExceeded: _f,
      ...none
    } = data;
    const r = parseBudgetNotification(none, attributes);
    if (!r.ok) throw new Error();
    expect(
      budgetNotificationToSignals(r.value, 'demo-project-001', t0),
    ).toEqual([]);
  });
});

describe('the period of a budget notification (#130)', () => {
  // `costIntervalStart` is the start of the budget's month: midnight Pacific, or 00:00 UTC in Google's own example.
  it.each([
    ['2026-12-01T08:00:00Z', '2026-12'],
    ['2026-07-01T07:00:00Z', '2026-07'],
    ['2026-12-01T00:00:00Z', '2026-12'],
  ])('a period starting %s is the month %s', (costIntervalStart, period) => {
    const [signal] = budgetNotificationToSignals(
      {
        budgetId: 'b',
        billingAccountId: 'a',
        budgetDisplayName: 'x',
        costAmount: 1,
        costIntervalStart,
        budgetAmount: 10,
        currencyCode: 'EUR',
        alertThresholdExceeded: 0.5,
      } as Parameters<typeof budgetNotificationToSignals>[0],
      'demo-project-001',
      new Date(costIntervalStart),
    );
    expect(signal.periodKey).toBe(period);
  });
});
