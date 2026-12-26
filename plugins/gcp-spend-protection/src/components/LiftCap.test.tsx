import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '@testing-library/react';
import { TestApiProvider } from '@backstage/frontend-test-utils';
import { gcpSpendApiRef, GcpSpendApiError } from '../api/GcpSpendClient';
import type { ProjectSpend, SpendSettings } from '../api/types';
import { LiftCap } from './LiftCap';
import { fakeApi, project, settings } from './testData';

const capped = (over: Partial<ProjectSpend> = {}) =>
  project({
    cap: { status: 'enforced' },
    lift: { allowed: true },
    ...over,
  });

function show(
  p: ProjectSpend,
  api = fakeApi(),
  s: SpendSettings = settings,
  onSaved = jest.fn(async () => {}),
) {
  render(
    <TestApiProvider apis={[[gcpSpendApiRef, api]]}>
      <LiftCap project={p} settings={s} onSaved={onSaved} />
    </TestApiProvider>,
  );
  return { api, onSaved };
}

const button = () => screen.getByRole('button', { name: 'Lift the cap' });
const reason = () => screen.getByRole('textbox', { name: /Why lift it/ });

describe('LiftCap (#149)', () => {
  it('shows nothing while no cap holds the project', () => {
    show(project());
    expect(screen.queryByText(/hard cap/i)).not.toBeInTheDocument();
  });

  it('says what happens next, and lifts only with a reason', async () => {
    const { api, onSaved } = show(capped(), fakeApi(), {
      ...settings,
      enforcementProvider: 'reversible-workload-stop',
    });
    expect(screen.getByText(/starts again what the cap stopped/)).toBeVisible();
    expect(
      screen.getByText(/does not apply again this billing month unless/),
    ).toBeVisible();
    await userEvent.click(button());
    expect(api.liftCap).not.toHaveBeenCalled();
    expect(screen.getByText('Say why before you lift it.')).toBeVisible();
    await userEvent.type(reason(), 'load test over');
    await userEvent.click(button());
    await waitFor(() =>
      expect(api.liftCap).toHaveBeenCalledWith('demo-project-001', {
        reason: 'load test over',
      }),
    );
    expect(await screen.findByText('The cap is lifted.')).toBeVisible();
    expect(onSaved).toHaveBeenCalled();
  });

  it('works with the keyboard', async () => {
    const { api } = show(capped());
    await userEvent.tab();
    expect(reason()).toHaveFocus();
    await userEvent.keyboard('why');
    await userEvent.tab();
    expect(button()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(api.liftCap).toHaveBeenCalled());
  });

  it('says that a lift is under way, and names what stays off', async () => {
    show(
      capped({
        cap: { status: 'lift_unconfirmed', note: 'web stays off.' },
      }),
    );
    expect(screen.getByText(/Lift under way, not confirmed/)).toBeVisible();
    expect(screen.getByText('web stays off.')).toBeVisible();
  });

  it('lets FinOps release a cap whose lift does not end, with a reason', async () => {
    const { api } = show(
      capped({ cap: { status: 'lift_unconfirmed' } }),
      fakeApi(),
      { ...settings, canManage: true },
    );
    await userEvent.type(reason(), 'restored by hand');
    await userEvent.click(
      screen.getByRole('button', { name: 'Release: restored by hand' }),
    );
    await waitFor(() =>
      expect(api.liftCap).toHaveBeenCalledWith('demo-project-001', {
        reason: 'restored by hand',
        release: true,
      }),
    );
  });

  it('offers no release to an owner', () => {
    show(capped({ cap: { status: 'lift_unconfirmed' } }));
    expect(
      screen.queryByRole('button', { name: /Release/ }),
    ).not.toBeInTheDocument();
  });

  it('tells someone who may not lift who can, and offers nothing', () => {
    show(capped({ lift: { allowed: false } }));
    expect(screen.getByText(/Who can lift it:.*FinOps/)).toBeVisible();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('shows the refusal of the backend', async () => {
    const api = fakeApi({
      liftCap: jest.fn(async () => {
        throw new GcpSpendApiError(409, 'BUSY', 'try again in a moment');
      }),
    });
    show(capped(), api);
    await userEvent.type(reason(), 'x');
    await userEvent.click(button());
    expect(await screen.findByText('try again in a moment')).toBeVisible();
  });
});
