/**
 * Issue #164: a failed read or a lost connection takes nothing away, and says what is not known. Money is at stake: a
 * second press never applies a thing twice.
 */
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestApiProvider } from '@backstage/frontend-test-utils';
import { GcpSpendApi, gcpSpendApiRef } from '../api/GcpSpendClient';
import type { ExceptionRequest, ProjectSpend } from '../api/types';
import { ApprovalQueue } from './ApprovalQueue';
import { LiftCap } from './LiftCap';
import { ProjectSpendPage } from './ProjectSpendPage';
import { fakeApi, project, settings } from './testData';

jest.setTimeout(30_000);

const lost = () => new TypeError('Failed to fetch');
const page = () => document.body.textContent ?? '';
const EARLIER = /what is shown below was read earlier/i;
const NEVER =
  /did not go through|could not be saved|not be put back|could not be restored/i;

const show = (api: GcpSpendApi, element: JSX.Element) =>
  render(
    <TestApiProvider apis={[[gcpSpendApiRef, api]]}>{element}</TestApiProvider>,
  );

/** A list of projects that can be cut and changed. */
function projects(first: ProjectSpend = project()) {
  const state = { now: first, down: false };
  const listProjects = jest.fn(async () => {
    if (state.down) throw lost();
    return { periodKey: '2026-12', projects: [state.now] };
  });
  return { state, listProjects };
}

const threshold = () => screen.getByLabelText(/monthly threshold/i);
async function openDrawer(value: string) {
  await userEvent.click(
    await screen.findByRole('button', { name: /Configure/ }),
  );
  await userEvent.clear(threshold());
  await userEvent.type(threshold(), value);
}
const save = () => screen.getByRole('button', { name: /^Save$/ });
const saved = (amount: number) =>
  project({
    policy: {
      monthlyThreshold: amount,
      currency: 'EUR',
      capMode: 'SOFT',
      pacingEnabled: true,
      isCapped: false,
    },
  });

describe('the page, when a read fails', () => {
  it('keeps the drawer, what was typed and the rows after a save', async () => {
    const { state, listProjects } = projects();
    show(
      fakeApi({
        listProjects,
        updatePolicy: jest.fn(async () => {
          state.down = true;
          return { outcome: 'applied' as const, budgetSync: 'PENDING' };
        }),
      }),
      <ProjectSpendPage />,
    );
    await openDrawer('321');
    await userEvent.click(save());
    await waitFor(() => expect(page()).toMatch(EARLIER));
    expect(threshold()).toHaveValue('321');
    expect(page()).toMatch(/Saved\./);
    expect(
      screen.getByRole('row', { name: /Demo A/, hidden: true }),
    ).toBeInTheDocument();
  });

  it('keeps the rows after Refresh, and the focus on Retry, then on the page', async () => {
    const { state, listProjects } = projects();
    show(fakeApi({ listProjects }), <ProjectSpendPage />);
    await screen.findByRole('row', { name: /Demo A/ });
    state.down = true;
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(page()).toMatch(EARLIER));
    expect(screen.getByRole('row', { name: /Demo A/ })).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(listProjects).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(retry).toHaveTextContent(/^Retry$/));
    expect(retry).toHaveFocus();
    state.down = false;
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it('keeps the focus on Retry when the first read fails', async () => {
    const { state, listProjects } = projects();
    state.down = true;
    show(fakeApi({ listProjects }), <ProjectSpendPage />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    retry.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(listProjects).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(retry).toHaveTextContent(/^Retry$/));
    expect(retry).toHaveFocus();
    state.down = false;
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('row', { name: /Demo A/ });
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });
});

describe('a save whose answer is lost', () => {
  const open = async (
    after: ProjectSpend | undefined,
    over: Partial<GcpSpendApi> = {},
  ) => {
    const reads = projects();
    const api = fakeApi({
      listProjects: reads.listProjects,
      updatePolicy: jest.fn(async () => {
        if (after) reads.state.now = after;
        else reads.state.down = true;
        throw lost();
      }),
      ...over,
    });
    show(api, <ProjectSpendPage />);
    await openDrawer('321');
    await userEvent.click(save());
    return { api, reads };
  };

  it('reads again and finds it saved', async () => {
    await open(saved(321));
    await waitFor(() => expect(page()).toMatch(/Read again: it was saved/));
    expect(page()).toMatch(/not known/);
    expect(page()).not.toMatch(NEVER);
    expect(threshold()).toHaveValue('321');
  });

  it('reads again and does not find it: what was typed stays', async () => {
    await open(saved(200));
    await waitFor(() => expect(page()).toMatch(/does not hold what you sent/));
    expect(page()).not.toMatch(NEVER);
    expect(threshold()).toHaveValue('321');
  });

  it('does not let it be sent again before it is read', async () => {
    const { api, reads } = await open(undefined);
    const again = await screen.findByRole('button', { name: 'Read again' });
    expect(page()).toMatch(/not known/);
    expect(save()).toBeDisabled();
    expect(api.updatePolicy).toHaveBeenCalledTimes(1);
    reads.state.down = false;
    reads.state.now = saved(321);
    await userEvent.click(again);
    await waitFor(() => expect(page()).toMatch(/Read again: it was saved/));
    expect(api.updatePolicy).toHaveBeenCalledTimes(1);
  });

  it('says it of the Google spend caps restored too', async () => {
    const changed = project({
      changedInGoogle: [
        { service: 'Gemini API', amount: 100, googleAmount: 50 },
      ],
    });
    const reads = projects(changed);
    show(
      fakeApi({
        listProjects: reads.listProjects,
        restoreCapAmount: jest.fn(async () => {
          reads.state.now = project();
          throw lost();
        }),
      }),
      <ProjectSpendPage />,
    );
    await userEvent.click(
      await screen.findByRole('button', { name: /Configure/ }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Restore the Google spend caps' }),
    );
    await waitFor(() => expect(page()).toMatch(/not known/));
    expect(page()).not.toMatch(NEVER);
  });
});

const request = (over: Partial<ExceptionRequest> = {}): ExceptionRequest => ({
  id: 7,
  version: 'v1',
  projectId: 'demo-project-001',
  requesterEmail: 'owner@example.com',
  requestedThreshold: 900,
  requestedCapMode: 'SOFT',
  requestedMarginPct: null,
  justification: 'a load test next week',
  createdAt: '2026-01-10T10:00:00.000Z',
  currentThreshold: 400,
  currentCapMode: 'SOFT',
  environment: 'dev',
  environmentKnown: true,
  spendToDate: 120,
  currentStopsAt: null,
  exceptions: {
    base: { monthlyThreshold: 400, capMode: 'SOFT', hardCapMarginPct: null },
    running: [],
  },
  lastDayMax: '2099-12-31',
  ceiling: 500,
  currency: 'EUR',
  ownRequest: false,
  givenByPolicy: false,
  stoppedBy: null,
  changedSince: false,
  ...over,
});

const DECISIONS = [
  ['approveException', /Approve the request of/, 'Confirm approval', false],
  ['rejectException', /Reject the request of/, 'Confirm rejection', true],
  ['settleException', /as already settled/, 'Close the request', true],
] as const;

describe.each(DECISIONS)(
  '%s whose answer is lost',
  (call, open, confirm, reasoned) => {
    const decide = async (listExceptions: jest.Mock) => {
      const api = fakeApi({
        listExceptions,
        [call]: jest.fn(async () => {
          throw lost();
        }),
      });
      show(api, <ApprovalQueue onDecided={jest.fn()} />);
      fireEvent.click(await screen.findByRole('button', { name: open }));
      const dialog = screen.getByRole('dialog');
      if (reasoned)
        fireEvent.change(within(dialog).getByRole('textbox'), {
          target: { value: 'No budget this quarter' },
        });
      await userEvent.click(
        within(dialog).getByRole('button', { name: confirm }),
      );
      return { api, dialog };
    };

    it('keeps the dialog and what was typed while the request still waits', async () => {
      const { dialog } = await decide(jest.fn(async () => [request()]));
      await waitFor(() =>
        expect(dialog).toHaveTextContent(/the request still waits/),
      );
      expect(dialog).toHaveTextContent(/not known/);
      expect(dialog).not.toHaveTextContent(NEVER);
      expect(dialog).toHaveTextContent(/decided only once/);
      // The reason, or the amount of an approval.
      expect(within(dialog).getAllByRole('textbox')[0]).toHaveValue(
        reasoned ? 'No budget this quarter' : '900',
      );
    });

    it('closes once the request is found gone, and says what is not known', async () => {
      let asked = false;
      await decide(
        jest.fn(async () => {
          const now = asked ? [] : [request()];
          asked = true;
          return now;
        }),
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(page()).toMatch(/no longer waits/));
      expect(page()).toMatch(/No answer came/);
    });

    it('cannot be confirmed again before the queue is read', async () => {
      const state = { down: false };
      let reads = 0;
      const { api, dialog } = await decide(
        jest.fn(async () => {
          reads += 1;
          if (reads > 1 && !state.down) throw lost();
          return [request()];
        }),
      );
      const again = await within(dialog).findByRole('button', {
        name: 'Read again',
      });
      expect(
        within(dialog).getByRole('button', { name: confirm }),
      ).toBeDisabled();
      expect(api[call]).toHaveBeenCalledTimes(1);
      state.down = true;
      await userEvent.click(again);
      await waitFor(() =>
        expect(dialog).toHaveTextContent(/the request still waits/),
      );
      expect(api[call]).toHaveBeenCalledTimes(1);
    });
  },
);

describe('the queue, when it cannot be read after a decision', () => {
  it('keeps its requests, told as read earlier, and the result', async () => {
    let decided = false;
    show(
      fakeApi({
        listExceptions: jest.fn(async () => {
          if (decided) throw lost();
          return [request()];
        }),
        rejectException: jest.fn(async () => {
          decided = true;
          return {};
        }),
      }),
      <ApprovalQueue onDecided={jest.fn()} />,
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /Reject the request of/ }),
    );
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), {
      target: { value: 'No' },
    });
    await userEvent.click(
      screen.getByRole('button', { name: 'Confirm rejection' }),
    );
    await waitFor(() => expect(page()).toMatch(EARLIER));
    expect(screen.getByRole('listitem')).toBeInTheDocument();
    expect(page()).toMatch(/Rejected for demo-project-001/);
  });
});

describe.each([
  ['a lift', 'Lift the cap', false],
  ['a release', 'Release: restored by hand', true],
])('%s whose answer is lost', (_, name, release) => {
  const ask = async (stale: boolean) => {
    const api = fakeApi({
      liftCap: jest.fn(async () => {
        throw lost();
      }),
    });
    show(
      api,
      <LiftCap
        project={project({
          cap: {
            status: release ? 'lift_unconfirmed' : 'enforced',
            provider: 'reversible-workload-stop',
          },
          lift: { allowed: true },
        })}
        settings={{ ...settings, canManage: true }}
        onRefresh={jest.fn(async () => {})}
        onWatch={jest.fn()}
        stale={stale}
      />,
    );
    await userEvent.type(
      screen.getByRole('textbox', { name: /Why lift it/ }),
      'load test over',
    );
    await userEvent.click(screen.getByRole('button', { name }));
    await waitFor(() =>
      expect(page()).toMatch(/No answer came|no answer came/),
    );
    for (const button of screen.getAllByRole('button'))
      await userEvent.click(button);
    return api;
  };

  it('is not sent a second time while it is not known', async () => {
    const api = await ask(true);
    expect(api.liftCap).toHaveBeenCalledTimes(1);
    expect(page()).toMatch(/not known/);
    expect(screen.getByRole('textbox', { name: /Why lift it/ })).toHaveValue(
      'load test over',
    );
  });

  if (release) {
    it('can be asked again once a read says the cap still holds', async () => {
      const api = await ask(false);
      expect(page()).toMatch(/Read again: the cap still holds/);
      expect(api.liftCap.mock.calls.length).toBeGreaterThan(1);
    });
  }
});
