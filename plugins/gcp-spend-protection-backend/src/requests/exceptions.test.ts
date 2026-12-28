import { mockServices } from '@backstage/backend-test-utils';
import type { Decision } from '../store/RequestDecisions';
import { expireApprovals, remindReturningCaps } from './exceptions';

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

describe('the end of an exception', () => {
  const ending = async (took: boolean) => {
    const done: string[] = [];
    await expireApprovals({
      store: { dailyCosts: async () => [] } as never,
      decisions: {
        due: async () => [{ requestId: 1, projectId: 'demo-project-001' }],
      } as never,
      writes: (async (work: (tx: unknown) => Promise<void>) =>
        work({
          capGate: { lock: async () => done.push('lock') },
          decisions: {
            end: async () => {
              done.push('end');
              return took;
            },
          },
          store: { getPolicy: async () => void done.push('read') },
          audit: { append: async () => done.push('audit') },
        })) as never,
      logger: mockServices.logger.mock(),
      now: () => new Date('2026-06-01T12:00:00Z'),
    } as never);
    return done;
  };

  // Another replica ended it between the list and here: nothing is read, written or told twice.
  it('does nothing when it was ended meanwhile', async () => {
    expect(await ending(false)).toEqual(['lock', 'end']);
  });

  it('holds the lock of the project before it takes the end', async () => {
    expect((await ending(true)).slice(0, 3)).toEqual(['lock', 'end', 'read']);
  });
});
