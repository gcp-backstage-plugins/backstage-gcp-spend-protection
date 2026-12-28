import { CapSetting, sameCap } from './CapGateStore';

const hard: CapSetting = {
  capMode: 'HARD',
  monthlyThreshold: 500,
  hardCapMarginPct: 20,
  currency: 'EUR',
  savedByAdmin: false,
  environment: 'dev',
};

describe('the same cap', () => {
  it.each([
    ['monthlyThreshold', 600],
    ['hardCapMarginPct', 30],
    ['currency', 'USD'],
    ['savedByAdmin', true],
    ['environment', 'prod'],
    ['capMode', 'SOFT'],
  ])('is another one with another %s', (key, value) => {
    expect(sameCap(hard, { ...hard })).toBe(true);
    expect(sameCap(hard, { ...hard, [key]: value } as CapSetting)).toBe(false);
  });
});
