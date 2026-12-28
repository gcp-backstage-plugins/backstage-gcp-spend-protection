import { mockServices } from '@backstage/backend-test-utils';
import type { Decision } from '../store/RequestDecisions';
import { remindReturningCaps } from './exceptions';

describe('the notice of a hard cap that comes back', () => {
  it('is not sent by who finds it already taken', async () => {
    const savedAt = new Date('2026-06-01T00:00:00Z');
    const decision: Decision = {
      requestId: 1,
      projectId: 'demo-project-001',
      approvedThreshold: 900,
      approvedCapMode: 'SOFT',
      approvedMarginPct: null,
      expiresOn: '2026-06-02',
      previous: {
        monthlyThreshold: 400,
        capMode: 'HARD',
        hardCapMarginPct: 20,
        savedByAdmin: false,
      },
      savedAt,
      mail: { to: 'owner@example.com', subject: 's', text: 't' },
    };
    const send = jest.fn();
    await remindReturningCaps({
      store: {
        dailyCosts: async () => [],
        getPolicy: async () =>
          ({
            projectId: decision.projectId,
            monthlyThreshold: 900,
            capMode: 'SOFT',
            hardCapMarginPct: null,
            currency: 'EUR',
            updatedAt: savedAt,
          } as never),
      },
      decisions: {
        running: async () => [decision],
        // Another replica took it between the list and the claim.
        claimReminder: async () => false,
      } as never,
      writes: (async () => {}) as never,
      environments: {},
      capAppliesOn: 'save',
      settings: {
        capReturnReminderDays: 3,
        finopsRecipients: [],
        shadow: false,
      },
      notifications: { id: 'test', send },
      logger: mockServices.logger.mock(),
      now: () => new Date('2026-06-01T12:00:00Z'),
    });
    expect(send).not.toHaveBeenCalled();
  });
});
