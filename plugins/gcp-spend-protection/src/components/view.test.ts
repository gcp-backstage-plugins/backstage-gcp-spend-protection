import {
  capBadge,
  capChangeText,
  capState,
  filterProjects,
  formatMoney,
  guardrailMessage,
  hardCapImpact,
  safeHref,
  percentOfThreshold,
  splitLinks,
  statusLabel,
  readAmount,
  amountText,
} from './view';
import type { ProjectSpend } from '../api/types';

const base: ProjectSpend = {
  projectId: 'demo-project-001',
  displayName: 'Demo A',
  environment: 'dev',
  accessLevel: 'configure',
  policy: {
    monthlyThreshold: 100,
    currency: 'EUR',
    capMode: 'SOFT',
    pacingEnabled: true,
    isCapped: false,
  },
  monthToDateNetCost: 50,
  pacing: {
    indicator: 'ON_TRACK',
    alert: false,
    spendRatio: 0.5,
    elapsedRatio: 0.5,
  },
  openAlerts: 0,
  alertLevel: null,
  effectiveThreshold: 100,
  thresholdIsDefault: false,
  hardCapMarginPct: null,
  dailySpend: [],
  topServices: [],
  budgetSync: null,
  pendingRequest: null,
};

describe('view helpers', () => {
  it('names the cap mode: Soft, Hard +N %, and Shadow when writes are simulated', () => {
    expect(capBadge(base, false)).toBe('Soft');
    const hard = {
      ...base,
      policy: { ...base.policy!, capMode: 'HARD' as const },
      hardCapMarginPct: 10,
    };
    const enforced = { ...hard, hardCap: { enforced: true as const } };
    expect(capBadge(enforced, false)).toBe('Hard +10%');
    expect(capBadge(hard, true)).toBe('Hard +10% (shadow)');
    expect(capBadge({ ...base, policy: null }, false)).toBe('None');
  });

  it('never reads a hard cap as active when the backend does not say it is enforced', () => {
    const hard = {
      ...base,
      policy: { ...base.policy!, capMode: 'HARD' as const },
      hardCapMarginPct: 10,
    };
    // An older backend says nothing: nothing is enforced.
    expect(capBadge(hard, false)).toBe('Hard +10% (not enforced)');
    expect(
      capBadge(
        {
          ...hard,
          hardCap: { enforced: false, reason: 'provider_unavailable' },
        },
        false,
      ),
    ).toBe('Hard +10% (not enforced)');
    // A cap in force stays one, also after the plugin went back to shadow mode.
    expect(capBadge({ ...hard, hardCap: { enforced: true } }, true)).toBe(
      'Hard +10%',
    );
  });

  it('says of a cap in force whether it is confirmed', () => {
    const cap = { status: 'enforced' as const };
    expect(capState({ ...base, cap })).toBe('capped');
    expect(
      capState({
        ...base,
        cap: { status: 'enforced', pausedServices: ['Gemini API'] },
      }),
    ).toBe('capped: Gemini API paused');
    expect(capState({ ...base, armedAtGoogle: ['Gemini API'] })).toBe(
      'a cap is still armed at Google',
    );
    expect(capState({ ...base, cap: { status: 'lift_unconfirmed' } })).toBe(
      'lift not confirmed',
    );
    for (const status of ['unknown', 'applying'] as const) {
      expect(capState({ ...base, cap: { status } })).toBe('cap not confirmed');
    }
    for (const status of ['failed', 'dry_run', 'lifted'] as const) {
      expect(capState({ ...base, cap: { status } })).toBeNull();
    }
    expect(capState(base)).toBeNull();
  });

  it('computes the share of the threshold, or nothing without a threshold', () => {
    expect(percentOfThreshold(base)).toBe(50);
    expect(
      percentOfThreshold({ ...base, effectiveThreshold: null }),
    ).toBeNull();
    expect(percentOfThreshold({ ...base, effectiveThreshold: 0 })).toBeNull();
  });

  it('filters by environment, pacing indicator and alert level', () => {
    const b = {
      ...base,
      projectId: 'demo-project-002',
      environment: 'prod',
      alertLevel: 'CRITICAL' as const,
      pacing: { ...base.pacing!, indicator: 'CRITICAL' },
    };
    const all = [base, b];
    expect(filterProjects(all, {}).map(p => p.projectId)).toEqual([
      'demo-project-001',
      'demo-project-002',
    ]);
    expect(
      filterProjects(all, { environment: 'prod' }).map(p => p.projectId),
    ).toEqual(['demo-project-002']);
    expect(
      filterProjects(all, { pacing: 'ON_TRACK' }).map(p => p.projectId),
    ).toEqual(['demo-project-001']);
    expect(
      filterProjects(all, { alertLevel: 'CRITICAL' }).map(p => p.projectId),
    ).toEqual(['demo-project-002']);
    expect(
      filterProjects(all, { alertLevel: 'NONE' }).map(p => p.projectId),
    ).toEqual(['demo-project-001']);
  });

  it('formats money with the currency, or a bare number without one', () => {
    expect(formatMoney(1234.5, 'EUR')).toMatch(/1,234\.50/);
    expect(formatMoney(1234.5, 'EUR')).toMatch(/€|EUR/);
    expect(formatMoney(12, null)).toBe('12.00');
  });

  it('explains each guardrail refusal of the backend', () => {
    expect(guardrailMessage('justification_required')).toMatch(
      /justification/i,
    );
    expect(guardrailMessage('below_minimum')).toMatch(/minimum/i);
    expect(guardrailMessage('confirmation_required')).toMatch(/confirm/i);
    expect(guardrailMessage('something_new')).toMatch(/something_new/);
  });

  it('words the hard-cap impact after the enforcement provider (decisions enforcement.native-cap-scope, cloud-run-zero)', () => {
    const native = hardCapImpact('gcp-native-spend-cap', '€250.00');
    expect(native).toMatch(/each eligible service/i);
    expect(native).toMatch(/gross cost/i);
    expect(native).toMatch(/keep running and accruing charges/i);
    expect(native).toMatch(/project total is not capped/i);
    expect(hardCapImpact('reversible-workload-stop', '€250.00')).toMatch(
      /scaled to zero/i,
    );
    expect(hardCapImpact('webhook', '€250.00')).toMatch(/webhook/i);
    expect(hardCapImpact('dry-run', '€250.00')).toMatch(/nothing is stopped/i);
    for (const p of [
      'gcp-native-spend-cap',
      'reversible-workload-stop',
      'webhook',
      'dry-run',
      'other',
    ]) {
      expect(hardCapImpact(p, '€250.00')).toContain('€250.00');
      expect(hardCapImpact(p, '€250.00')).toMatch(/billing is never unlinked/i);
    }
  });

  it('links only to http(s) URLs (a change request URL comes from another system)', () => {
    expect(safeHref('https://git.example.com/cr/1')).toBe(
      'https://git.example.com/cr/1',
    );
    expect(safeHref('http://git.example.com/cr/1')).toBe(
      'http://git.example.com/cr/1',
    );
    expect(safeHref(['javascript', 'alert(1)'].join(':'))).toBeUndefined();
    expect(safeHref(' JavaScript:alert(1)')).toBeUndefined();
    expect(safeHref('data:text/html,x')).toBeUndefined();
    expect(safeHref('not a url')).toBeUndefined();
    expect(safeHref(null)).toBeUndefined();
  });
});

describe('statusLabel (#104)', () => {
  it.each([
    ['ON_TRACK', 'On track'],
    ['AHEAD', 'Ahead of pace'],
    ['WARNING', 'Warning'],
    ['CRITICAL', 'Critical'],
    ['INFO', 'Information'],
    ['NONE', 'None'],
    ['PENDING', 'Pending'],
    ['SHADOW', 'Simulated (shadow mode)'],
    ['SYNCED', 'Up to date'],
    ['FAILED', 'Failed'],
    ['REFUSED', 'Change refused'],
    ['AWAITING_MERGE', 'Waiting for merge'],
    ['APPROVED', 'Approved'],
    ['REJECTED', 'Rejected'],
    ['SOFT', 'Soft'],
    ['HARD', 'Hard'],
  ])('says %s as %s', (status, words) => {
    expect(statusLabel(status)).toBe(words);
  });
  it.each(['SOMETHING_NEW', 'toString'])('shows %s as it is', status => {
    expect(statusLabel(status)).toBe(status);
  });
});

describe('splitLinks (#104)', () => {
  const url = 'https://git.example.com/cr/1';
  it('separates the http links of a text, punctuation left outside', () => {
    expect(splitLinks(`see ${url} (or ${url}), then ${url}.`)).toEqual([
      { text: 'see ' },
      { text: url, href: url },
      { text: ' (or ' },
      { text: url, href: url },
      { text: '), then ' },
      { text: url, href: url },
      { text: '.' },
    ]);
  });
  it('leaves a text without a link whole, and never links another scheme', () => {
    const script = ['javascript', 'alert(1)'].join(':');
    expect(splitLinks(`no link ${script}`)).toEqual([
      { text: `no link ${script}` },
    ]);
  });
});

describe('a cap that waits for the merge of the budget file (#96)', () => {
  const hard: ProjectSpend = {
    ...base,
    policy: { ...base.policy!, capMode: 'HARD' },
    hardCapMarginPct: 20,
    hardCap: { enforced: true },
  };
  const kept = { capMode: 'HARD' as const, capAmount: 120 };
  const none = { capMode: 'SOFT' as const, capAmount: null };

  it.each([
    [
      { state: 'waiting' as const, inForce: kept },
      'Hard +20% (waits for merge)',
    ],
    [{ state: 'refused' as const, inForce: none }, 'Hard +20% (not applied)'],
    [{ state: 'differs' as const, inForce: kept }, 'Hard +20% (file differs)'],
  ])('never reads as in force: %o', (capChange, badge) => {
    expect(capBadge({ ...hard, capChange }, false)).toBe(badge);
  });

  it.each([
    [
      { state: 'waiting' as const, changeRequestUrl: 'u', inForce: kept },
      'Waits for the merge of the change request. Until then: a hard cap of €120.00.',
    ],
    [
      { state: 'waiting' as const, inForce: none },
      'Waits for a merge: its change request is not opened yet. Until then: no hard cap.',
    ],
    [
      { state: 'refused' as const, inForce: kept },
      'Not applied: the change request was closed without a merge. The cap stays: a hard cap of €120.00.',
    ],
    [
      { state: 'differs' as const, detail: 'D', inForce: kept },
      'The budget file differs from what was saved (D). The cap stays: a hard cap of €120.00.',
    ],
  ])('says %o', (capChange, text) => {
    expect(capChangeText({ ...hard, capChange }, 'EUR')).toBe(text);
  });

  const open = (
    onMerge: 'applies' | 'nothing',
    carries: { capMode: 'SOFT' | 'HARD'; capAmount: number | null } = kept,
  ) => ({
    url: 'u',
    carries,
    onMerge,
  });

  it.each([
    [
      {
        state: 'open_request' as const,
        openRequest: open('nothing'),
        inForce: none,
      },
      'Another change request is still open and carries a hard cap of €120.00: merging it applies nothing, a later save cancelled it.',
    ],
    [
      {
        state: 'open_request' as const,
        openRequest: open('applies', none),
        inForce: kept,
      },
      'Another change request is still open and carries no hard cap: merging it applies that.',
    ],
    [
      {
        state: 'waiting' as const,
        openRequest: open('applies'),
        inForce: none,
      },
      'Waits for a merge: proposed once the open change request is merged or closed. Until then: no hard cap. Another change request is still open and carries a hard cap of €120.00: merging it applies that.',
    ],
  ])('says what an open request would do: %o', (capChange, text) => {
    expect(capChangeText({ ...hard, capChange }, 'EUR')).toBe(text);
  });

  it('keeps the badge of the saved cap when only an open request differs', () => {
    expect(
      capBadge(
        {
          ...hard,
          capChange: {
            state: 'open_request',
            openRequest: open('nothing'),
            inForce: kept,
          },
        },
        false,
      ),
    ).toBe('Hard +20%');
  });

  it('says nothing without a change', () => {
    expect(capChangeText(hard, 'EUR')).toBeNull();
  });
});

describe('readAmount', () => {
  it.each([
    ['1500', 1500],
    [' 1500.50 ', 1500.5],
    ['.5', 0.5],
    ['10.', 10],
  ])('reads %s', (text, amount) => {
    expect(readAmount(text)).toEqual({ amount });
  });

  it.each(['10,000', '1,5', 'ten', '0', '0.0', '1e3', `1${'0'.repeat(400)}`])(
    'refuses %s',
    text => {
      expect(readAmount(text).amount).toBeUndefined();
      expect(readAmount(text).error).toBeTruthy();
    },
  );

  it.each(['1.000', ' 12.500 ', '0.125', '.500'])(
    'refuses %s, which reads two ways',
    text => {
      expect(readAmount(text).amount).toBeUndefined();
      expect(readAmount(text).error).toContain('can be read two ways');
    },
  );

  it.each([
    [1000.125, '1000.1250'],
    [1000.5, '1000.5'],
    [1000, '1000'],
  ])('writes %s as a text it reads back', (amount, text) => {
    expect(amountText(amount)).toBe(text);
    expect(readAmount(text)).toEqual({ amount });
  });

  it('says nothing of an empty field', () => {
    expect(readAmount('  ')).toEqual({});
  });
});

describe('statusLabel of a request closed as settled (#160)', () => {
  it('reads as settled', () => {
    expect(statusLabel('SETTLED')).toBe('Settled');
  });
});
