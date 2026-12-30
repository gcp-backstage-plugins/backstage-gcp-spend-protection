import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { TestApiProvider } from '@backstage/frontend-test-utils';
import {
  GcpSpendApi,
  gcpSpendApiRef,
  GcpSpendApiError,
} from '../api/GcpSpendClient';
import type { ExceptionRequest } from '../api/types';
import { ApprovalQueue } from './ApprovalQueue';
import { fakeApi } from './testData';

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
    base: {
      monthlyThreshold: 400,
      capMode: 'SOFT',
      hardCapMarginPct: null,
    },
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

function show(api: GcpSpendApi, onDecided = jest.fn(), shadowMode?: boolean) {
  render(
    <TestApiProvider apis={[[gcpSpendApiRef, api]]}>
      <ApprovalQueue onDecided={onDecided} shadowMode={shadowMode} />
    </TestApiProvider>,
  );
  return onDecided;
}
const listing = (...items: ExceptionRequest[]) => ({
  listExceptions: jest.fn(async () => items),
});
const press = async (name: RegExp) =>
  fireEvent.click(await screen.findByRole('button', { name }));
const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('ApprovalQueue', () => {
  it('says what is asked, by whom and why', async () => {
    show(fakeApi(listing(request())));
    const item = await screen.findByRole('listitem');
    for (const text of [
      'demo-project-001',
      'owner@example.com',
      '900',
      '400',
      '500',
      'a load test next week',
    ]) {
      expect(item).toHaveTextContent(text);
    }
  });

  it('links the ticket when its address is http(s)', async () => {
    show(
      fakeApi(
        listing(
          request({ ticketKey: 'FIN-1', ticketUrl: 'https://x.test/FIN-1' }),
          request({
            id: 8,
            ticketKey: 'FIN-2',
            ticketUrl: 'ftp://x.test/FIN-2',
          }),
        ),
      ),
    );
    expect(await screen.findByRole('link', { name: 'FIN-1' })).toHaveAttribute(
      'href',
      'https://x.test/FIN-1',
    );
    expect(screen.queryByRole('link', { name: 'FIN-2' })).toBeNull();
    expect(screen.getByText(/FIN-2/)).toBeInTheDocument();
  });

  it('says when nothing waits', async () => {
    show(fakeApi(listing()));
    expect(
      await screen.findByText('No request is waiting.'),
    ).toBeInTheDocument();
  });

  it('shows a failure and offers to retry', async () => {
    const listExceptions = jest
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue([]);
    show(fakeApi({ listExceptions }));
    await press(/Retry/);
    expect(
      await screen.findByText('No request is waiting.'),
    ).toBeInTheDocument();
  });

  it('lets you decide your own request, and says it is recorded as such', async () => {
    const api = fakeApi(listing(request({ ownRequest: true })));
    const onDecided = show(api);
    const item = await screen.findByRole('listitem');
    expect(item).toHaveTextContent(
      'Your own request: your decision is recorded as such in the audit log.',
    );
    expect(screen.getByRole('button', { name: /Reject/ })).toBeInTheDocument();
    await press(/Approve/);
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'This is your own request',
    );
    expect(api.approveException).not.toHaveBeenCalled();
    await press(/Confirm approval/);
    await waitFor(() => expect(onDecided).toHaveBeenCalled());
  });

  it('approves what was asked, with an end date', async () => {
    const api = fakeApi(listing(request()));
    const onDecided = show(api);
    await press(/Approve/);
    type(/Holds until/, '2099-01-31');
    await press(/Confirm approval/);
    await waitFor(() => expect(onDecided).toHaveBeenCalled());
    expect(api.approveException).toHaveBeenCalledWith(7, {
      version: 'v1',
      monthlyThreshold: 900,
      expiresOn: '2099-01-31',
    });
    expect(api.listExceptions).toHaveBeenCalledTimes(2);
  });

  it('does not approve an amount that is none', async () => {
    const api = fakeApi(listing(request()));
    show(api);
    await press(/Approve/);
    type(/Monthly threshold/, 'many');
    expect(
      screen.getByRole('button', { name: /Confirm approval/ }),
    ).toBeDisabled();
  });

  it('asks before approving over a policy saved since', async () => {
    const api = fakeApi(listing(request({ changedSince: true })));
    show(api);
    await press(/Approve/);
    const confirm = screen.getByRole('button', { name: /Confirm approval/ });
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /saved since/ }));
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(api.approveException).toHaveBeenCalledWith(7, {
        version: 'v1',
        monthlyThreshold: 900,
        overChange: true,
      }),
    );
  });

  it('rejects only with a reason', async () => {
    const api = fakeApi(listing(request()));
    show(api);
    await press(/Reject/);
    const confirm = screen.getByRole('button', { name: /Confirm rejection/ });
    expect(confirm).toBeDisabled();
    type(/Reason/, ' use the sandbox ');
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(api.rejectException).toHaveBeenCalledWith(7, {
        version: 'v1',
        reason: 'use the sandbox',
      }),
    );
  });

  it('reloads and says it when somebody else was faster', async () => {
    const api = fakeApi({
      ...listing(request()),
      approveException: jest.fn(async () => {
        throw new GcpSpendApiError(409, 'ALREADY_DECIDED', 'already decided');
      }),
    });
    const onDecided = show(api);
    await press(/Approve/);
    await press(/Confirm approval/);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'already decided',
    );
    expect(api.listExceptions).toHaveBeenCalledTimes(2);
    expect(onDecided).toHaveBeenCalled();
  });

  const confirmButton = () =>
    screen.getByRole('button', { name: /Confirm approval/ });
  const open = async (over: Partial<ExceptionRequest> = {}) => {
    const api = fakeApi(listing(request(over)));
    show(api);
    await press(/Approve/);
    return api;
  };
  const hard = {
    requestedCapMode: 'HARD' as const,
    requestedMarginPct: 20,
    spendToDate: 700,
  };

  it.each(['10,000', '1,5', '10 000', '1e4', '0x10', '1.000,5', '0', '-4'])(
    'refuses the amount %s with what is wanted',
    async text => {
      await open();
      type(/Monthly threshold/, text);
      expect(screen.getByRole('alert')).toHaveTextContent(
        /for example 1500\.50|above 0/,
      );
      expect(confirmButton()).toBeDisabled();
    },
  );

  it('says the amount it read before the confirmation', async () => {
    await open();
    type(/Monthly threshold/, '10000');
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Read as €10,000.00 a month.',
    );
  });

  it('shows the environment, the spend, the cap margin and where it stops', async () => {
    show(fakeApi(listing(request({ ...hard, currentStopsAt: 480 }))));
    const item = await screen.findByRole('listitem');
    for (const text of [
      'Environment: dev',
      'Spent this month: €700.00',
      'margin of 20%',
      'would stop at €1,080.00',
      'stopping at €480.00',
    ]) {
      expect(item).toHaveTextContent(text);
    }
  });

  it('says in clear that a hard cap is under what is spent', async () => {
    await open(hard);
    expect(screen.getByRole('dialog')).toHaveTextContent('stops at €1,080.00');
    expect(screen.queryByText(/under what is already spent/)).toBeNull();
    for (const amount of ['500', '583.33']) {
      type(/Monthly threshold/, amount);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'under what is already spent',
      );
    }
  });

  const capped = (monthlyThreshold: number) => ({
    monthlyThreshold,
    capMode: 'HARD' as const,
    hardCapMarginPct: 20,
  });

  it('says when the hard cap comes back after the last day', async () => {
    await open({ exceptions: { base: capped(400), running: [] } });
    expect(screen.queryByText(/comes back: the project stops/)).toBeNull();
    type(/Holds until/, '2099-01-31');
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'After 2099-01-31 the hard cap comes back: the project stops at €480.00.',
    );
  });

  it('says when an earlier exception brings one back, and then what was before', async () => {
    await open({
      exceptions: {
        base: capped(400),
        running: [{ expiresOn: '2099-03-31', ...capped(1000) }],
      },
    });
    type(/Holds until/, '2099-01-31');
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(
      'After 2099-01-31 the hard cap comes back: the project stops at €1,200.00.',
    );
    expect(dialog).toHaveTextContent(
      'After 2099-03-31 the hard cap comes back: the project stops at €480.00.',
    );
  });

  it('refuses "1.000" with what to write', async () => {
    await open();
    type(/Monthly threshold/, '1.000');
    expect(screen.getByRole('alert')).toHaveTextContent(
      '"1.000" can be read two ways: write 1000 for the larger amount, 1.00 for the smaller.',
    );
    expect(confirmButton()).toBeDisabled();
  });

  it('refuses a last day beyond the limit', async () => {
    await open({ lastDayMax: '2099-01-31' });
    type(/Holds until/, '2099-02-01');
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Choose a day up to 2099-01-31.',
    );
    expect(confirmButton()).toBeDisabled();
    type(/Holds until/, '2099-01-31');
    expect(confirmButton()).toBeEnabled();
  });

  it('says shadow mode in the dialog', async () => {
    show(fakeApi(listing(request())), jest.fn(), true);
    await press(/Approve/);
    expect(screen.getByRole('dialog')).toHaveTextContent('Shadow mode');
  });

  it('says when the inventory cannot be read', async () => {
    show(fakeApi(listing(request({ environmentKnown: false }))));
    expect(await screen.findByRole('listitem')).toHaveTextContent(
      'inventory cannot be read',
    );
  });

  const refusing = (code: string, after: Partial<ExceptionRequest>) => {
    const listExceptions = jest
      .fn()
      .mockResolvedValueOnce([request()])
      .mockResolvedValue([request(after)]);
    return fakeApi({
      listExceptions,
      approveException: jest.fn(async () => {
        throw new GcpSpendApiError(409, code, 'the policy was saved');
      }),
    });
  };

  it('reads the list again on a refusal, shows the choice and focuses it', async () => {
    const api = refusing('POLICY_CHANGED', { changedSince: true });
    show(api);
    await press(/Approve/);
    await press(/Confirm approval/);
    const box = await screen.findByRole('checkbox', { name: /saved since/ });
    expect(api.listExceptions).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(box).toHaveFocus());
    expect(confirmButton()).toBeDisabled();
  });

  it('reads the list again on any refusal and focuses what it says', async () => {
    const api = refusing('POLICY_REJECTED', { spendToDate: 777 });
    show(api);
    await press(/Approve/);
    await press(/Confirm approval/);
    await screen.findByText('the policy was saved');
    await waitFor(() =>
      expect(screen.getByRole('dialog')).toHaveTextContent('€777.00'),
    );
    expect(screen.getByRole('dialog')).toContainElement(
      document.activeElement as HTMLElement,
    );
    expect(document.activeElement).not.toBe(document.body);
  });

  it('gives the focus to the queue after a decision', async () => {
    const listExceptions = jest
      .fn()
      .mockResolvedValueOnce([request()])
      .mockResolvedValue([]);
    show(fakeApi({ listExceptions }));
    await press(/Approve/);
    await press(/Confirm approval/);
    await screen.findByText('No request is waiting.');
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement).toHaveTextContent('Requests to decide');
    expect(document.activeElement).toHaveAttribute('tabindex', '-1');
  });

  it('warns at the very amount already spent', async () => {
    await open({ ...hard, spendToDate: 600 });
    type(/Monthly threshold/, '500');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'under what is already spent',
    );
  });

  it('says nothing of a cap that stops no sooner than the one approved', async () => {
    await open({
      ...hard,
      spendToDate: 0,
      exceptions: { base: capped(2000), running: [] },
    });
    type(/Holds until/, '2099-01-31');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('comes back: the');
  });

  describe('a request already settled (#160)', () => {
    const settleApi = (over: Partial<ExceptionRequest> = {}) =>
      fakeApi(listing(request(over)));

    it('says that the policy gives what was asked, and suggests to close it', async () => {
      show(settleApi({ givenByPolicy: true }));
      const item = await screen.findByRole('listitem');
      expect(item).toHaveTextContent(
        'The policy in force already gives what is asked: close it as already settled.',
      );
      const [first] = within(item).getAllByRole('button');
      expect(first).toHaveAccessibleName(/as already settled/);
    });

    it('offers it too where the policy does not give it, without saying so', async () => {
      show(settleApi());
      const item = await screen.findByRole('listitem');
      expect(item).not.toHaveTextContent('already gives');
      const buttons = within(item).getAllByRole('button');
      expect(buttons[0]).toHaveAccessibleName(/Approve/);
      expect(buttons.at(-1)).toHaveAccessibleName(/as already settled/);
    });

    const closing = async (over: Partial<ExceptionRequest>) => {
      const api = settleApi(over);
      (api.settleException as jest.Mock).mockResolvedValue({ mailed: true });
      const onDecided = show(api);
      await press(/as already settled/);
      return { api, onDecided };
    };
    const close = () =>
      screen.getByRole('button', { name: /Close the request/ });

    it('closes what the policy gives without a reason, and says what is mailed', async () => {
      const { api, onDecided } = await closing({ givenByPolicy: true });
      expect(screen.getByRole('dialog')).toHaveTextContent(
        'The requester is mailed that the policy in force already gives it.',
      );
      expect(screen.queryByLabelText(/Reason/)).toBeNull();
      fireEvent.click(close());
      await waitFor(() => expect(onDecided).toHaveBeenCalled());
      expect(api.settleException).toHaveBeenCalledWith(7, {
        version: 'v1',
        given: true,
      });
    });

    it('asks a reason when it does not, and says it is mailed', async () => {
      const { api, onDecided } = await closing({});
      expect(screen.getByRole('dialog')).toHaveTextContent(
        'The policy in force does not give what is asked',
      );
      expect(close()).toBeDisabled();
      type(/Reason/, '  saved less  ');
      fireEvent.click(close());
      await waitFor(() => expect(onDecided).toHaveBeenCalled());
      expect(api.settleException).toHaveBeenCalledWith(7, {
        version: 'v1',
        given: false,
        reason: 'saved less',
      });
    });

    it.each([
      ['stopping', 'A hard cap is stopping the project.'],
      ['stopped', 'A hard cap has stopped the project: lift it.'],
      [
        'unknown',
        'A hard cap may have stopped the project: check it, then lift.',
      ],
      [
        'lift_unconfirmed',
        'The lift of its hard cap is not confirmed: the project may still be stopped.',
      ],
    ] as const)('says what still stops the project: %s', async (by, words) => {
      show(settleApi({ stoppedBy: by }));
      expect(await screen.findByRole('listitem')).toHaveTextContent(words);
      await press(/as already settled/);
      expect(screen.getByRole('dialog')).toHaveTextContent(words);
    });

    it('is offered on your own request too', async () => {
      show(settleApi({ ownRequest: true, givenByPolicy: true }));
      await press(/as already settled/);
      expect(screen.getByRole('dialog')).toHaveTextContent(
        'This is your own request',
      );
    });
  });
});
