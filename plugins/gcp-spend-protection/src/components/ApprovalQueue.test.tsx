import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  ceiling: 500,
  currency: 'EUR',
  ownRequest: false,
  changedSince: false,
  ...over,
});

function show(api: GcpSpendApi, onDecided = jest.fn()) {
  render(
    <TestApiProvider apis={[[gcpSpendApiRef, api]]}>
      <ApprovalQueue onDecided={onDecided} />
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

  it('offers no decision on your own request, and says why', async () => {
    show(fakeApi(listing(request({ ownRequest: true }))));
    const item = await screen.findByRole('listitem');
    expect(item).toHaveTextContent('somebody else decides it');
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reject/ })).toBeNull();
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
});
