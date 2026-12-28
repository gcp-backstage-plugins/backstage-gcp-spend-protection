import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestApiProvider } from '@backstage/frontend-test-utils';
import { gcpSpendApiRef, GcpSpendApiError } from '../api/GcpSpendClient';
import type { ProjectSpend, SpendSettings } from '../api/types';
import { LiftCap } from './LiftCap';
import { fakeApi, project, settings } from './testData';

type Cap = NonNullable<ProjectSpend['cap']>;

const capped = (over: Partial<ProjectSpend> = {}) =>
  project({
    cap: { status: 'enforced', provider: 'reversible-workload-stop' },
    lift: { allowed: true },
    ...over,
  });
const held = (cap: Partial<Cap>, over: Partial<ProjectSpend> = {}) =>
  capped({ cap: { status: 'enforced', ...cap }, ...over });
/** The project once nothing holds it. */
const ended = (cap: Partial<Cap> = {}) =>
  project({
    cap: { status: 'lifted', provider: 'reversible-workload-stop', ...cap },
  });

function show(
  p: ProjectSpend,
  api = fakeApi(),
  s: SpendSettings = settings,
  onRefresh = jest.fn(async () => {}),
) {
  const onWatch = jest.fn();
  const ui = (now: ProjectSpend) => (
    <TestApiProvider apis={[[gcpSpendApiRef, api]]}>
      <LiftCap
        project={now}
        settings={s}
        onRefresh={onRefresh}
        onWatch={onWatch}
      />
    </TestApiProvider>
  );
  const view = render(ui(p));
  return {
    api,
    onRefresh,
    onWatch,
    /** The page read the project again. */
    reread: (now: ProjectSpend) => view.rerender(ui(now)),
  };
}

const button = () => screen.getByRole('button', { name: 'Lift the cap' });
const reason = () => screen.getByRole('textbox', { name: /Why lift it/ });
const lift = async () => {
  await userEvent.type(reason(), 'load test over');
  await userEvent.click(button());
};
const failing = (e: unknown) =>
  fakeApi({
    liftCap: jest.fn(async () => {
      throw e;
    }),
  });
const page = () => document.body.textContent ?? '';

describe('LiftCap (#149)', () => {
  it('lifts only with a reason, and says on the field what is missing', async () => {
    const { api, onRefresh } = show(capped());
    await userEvent.click(button());
    expect(api.liftCap).not.toHaveBeenCalled();
    expect(reason()).toBeInvalid();
    expect(reason()).toHaveAccessibleDescription(
      /Say why before you lift it\./,
    );
    await userEvent.type(reason(), '   ');
    await userEvent.click(button());
    expect(api.liftCap).not.toHaveBeenCalled();
    await userEvent.type(reason(), 'over ');
    expect(reason()).toBeValid();
    await userEvent.click(button());
    await waitFor(() =>
      expect(api.liftCap).toHaveBeenCalledWith('demo-project-001', {
        reason: 'over',
      }),
    );
    expect(onRefresh).toHaveBeenCalled();
  });

  it('takes no more than 500 characters of reason', () => {
    show(capped());
    expect(reason()).toHaveAttribute('maxlength', '500');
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

  it('sends one lift while it waits for the answer', async () => {
    const api = fakeApi({
      liftCap: jest.fn(() => new Promise<never>(() => {})),
    });
    show(capped(), api);
    await lift();
    await userEvent.click(button());
    expect(api.liftCap).toHaveBeenCalledTimes(1);
  });

  // The words are those of the cap that acted, whatever is configured today.
  it.each([
    [
      'reversible-workload-stop',
      'gcp-native-spend-cap',
      /starts again what this cap stopped/,
    ],
    [
      'gcp-native-spend-cap',
      'reversible-workload-stop',
      /resumes the services Google paused/,
    ],
    ['webhook', 'gcp-native-spend-cap', /tells your organization's receiver/],
    ['custom-x', 'webhook', /asks the provider custom-x to undo the cap/],
  ])('words a cap of %s while %s is configured', (provider, today, words) => {
    show(held({ provider }), fakeApi(), {
      ...settings,
      enforcementProvider: today,
    });
    expect(page()).toMatch(words);
    expect(page()).toMatch(/does not apply again this billing month unless/);
  });

  it('names each service that resumes and each cap that stays armed', () => {
    show(
      held({
        provider: 'gcp-native-spend-cap',
        pausedServices: ['Gemini API', 'Cloud Run'],
        armedServices: ['Cloud Run functions'],
      }),
    );
    expect(page()).toMatch(/resumes Gemini API, Cloud Run/);
    expect(page()).toMatch(
      /still armed for Cloud Run functions: Google can still pause/,
    );
  });

  it('names a cap still armed at Google beside another provider', () => {
    show(capped({ armedAtGoogle: ['Gemini API'] }));
    expect(page()).toMatch(/still armed for Gemini API/);
  });

  it('says how many resources the cap left running', () => {
    show(held({ provider: 'reversible-workload-stop', keptRunning: 2 }));
    expect(page()).toMatch(/2 resource\(s\) it could not stop kept running/);
  });

  it('says that a lift is under way, what stays off, and what happens after 7 days', () => {
    show(
      held({
        provider: 'reversible-workload-stop',
        status: 'lift_unconfirmed',
        note: 'web stays off.\nbatch stays off.',
      }),
    );
    expect(page()).toMatch(/Lift under way, not confirmed/);
    expect(screen.getByText('web stays off.')).toBeVisible();
    expect(screen.getByText('batch stays off.')).toBeVisible();
    expect(page()).toMatch(/for 7 days.*no new cap.*FinOps releases/);
    expect(
      screen.getByRole('button', { name: 'Ask to lift again' }),
    ).toBeVisible();
  });

  it('lets FinOps release a cap whose lift does not end, with a reason', async () => {
    const { api, reread } = show(
      held({
        status: 'lift_unconfirmed',
        provider: 'gcp-native-spend-cap',
        pausedServices: ['Gemini API'],
      }),
      fakeApi(),
      { ...settings, canManage: true },
    );
    expect(page()).toMatch(/only once the project is restored by hand/i);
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
    reread(ended({ outcome: 'web stays off.' }));
    expect(page()).toMatch(
      /Recorded as restored by hand: the provider was not called/,
    );
    expect(screen.getByText('web stays off.')).toBeVisible();
    // Nothing was resumed: no provider was called.
    expect(page()).not.toMatch(/Resuming/);
  });

  it('offers no release to an owner, nor before a lift', () => {
    show(held({ status: 'lift_unconfirmed' }));
    expect(screen.queryByRole('button', { name: /Release/ })).toBeNull();
  });

  it('offers no release while no lift was asked', () => {
    show(capped(), fakeApi(), { ...settings, canManage: true });
    expect(screen.queryByRole('button', { name: /Release/ })).toBeNull();
  });

  it.each([
    [{ allowed: false }, /an owner of this project.*or FinOps/],
    [{ allowed: false, finopsOnly: true }, /Who can lift it: FinOps only/],
  ])('tells someone who may not lift who can (%j)', (offer, who) => {
    show(capped({ lift: offer }));
    expect(page()).toMatch(who);
    expect(screen.queryByRole('button', { name: /Lift/ })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it.each([
    [409, 'CAP_BUSY', 'try again in a moment'],
    [409, 'NOT_CAPPED', 'no cap is in force on this project'],
    [503, 'PROVIDER_UNAVAILABLE', 'the provider is not available'],
    [403, 'FORBIDDEN', 'gcp.spend.admin.manage is required'],
    [400, 'INVALID_REQUEST', 'invalid lift body'],
  ])('shows a refusal (%s %s) and reads again', async (status, code, text) => {
    const { onRefresh } = show(
      capped(),
      failing(new GcpSpendApiError(status, code, text)),
    );
    await lift();
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(page()).toMatch(/Not lifted/);
    expect(onRefresh).toHaveBeenCalled();
  });

  it('says of a lift the provider did not confirm that it is asked again', async () => {
    const { onRefresh } = show(
      capped(),
      failing(new GcpSpendApiError(502, 'UPSTREAM_ERROR', 'did not lift')),
    );
    await lift();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /did not confirm the lift.*asks again/,
    );
    expect(onRefresh).toHaveBeenCalled();
  });

  // Nothing says what happened: never "failed".
  it.each([
    [
      'a proxy time-out',
      new GcpSpendApiError(504, 'HTTP_504', 'request failed'),
    ],
    ['a bad gateway', new GcpSpendApiError(502, 'HTTP_502', 'request failed')],
    [
      'a server error',
      new GcpSpendApiError(500, 'INTERNAL', 'internal server error'),
    ],
    ['a lost connection', new TypeError('Failed to fetch')],
  ])('after %s, says that it is being checked', async (_n, e) => {
    const { reread, onWatch, onRefresh } = show(capped(), failing(e));
    await lift();
    expect(await screen.findByRole('status')).toHaveTextContent(
      /Being checked/,
    );
    expect(page()).not.toMatch(/failed|Not lifted|could not be lifted/i);
    expect(onWatch).toHaveBeenLastCalledWith(true);
    expect(onRefresh).toHaveBeenCalled();
    reread(ended());
    expect(page()).toMatch(/The cap is lifted\./);
    expect(onWatch).toHaveBeenLastCalledWith(false);
  });

  it('follows a lift that was accepted, to its end and what came back', async () => {
    const api = fakeApi({
      liftCap: jest.fn(async () => ({
        cap: { status: 'lift_unconfirmed' as const },
      })),
    });
    const { reread, onWatch } = show(capped(), api);
    await lift();
    expect(await screen.findByRole('status')).toHaveTextContent(
      /Lift under way/,
    );
    reread(held({ status: 'lift_unconfirmed' }));
    expect(onWatch).toHaveBeenLastCalledWith(true);
    reread(ended({ outcome: 'running again: web\nbatch is left as it is.' }));
    expect(page()).toMatch(/The cap is lifted\./);
    expect(screen.getByText('running again: web')).toBeVisible();
    expect(screen.getByText('batch is left as it is.')).toBeVisible();
    expect(onWatch).toHaveBeenLastCalledWith(false);
  });

  it('says of paused services that they resume, and what stays armed', async () => {
    const { reread } = show(
      held({
        provider: 'gcp-native-spend-cap',
        pausedServices: ['Gemini API'],
        armedServices: ['Cloud Run'],
      }),
    );
    await lift();
    act(() => reread(ended({ provider: 'gcp-native-spend-cap' })));
    expect(page()).toMatch(/Resuming, within an hour: Gemini API\./);
    expect(page()).toMatch(/still armed for Cloud Run/);
  });

  it('tells the end of a lift it did not ask for', () => {
    show(ended({ outcome: 'running again: web' }));
    expect(page()).toMatch(/The cap is lifted\./);
    expect(screen.queryByRole('button', { name: /Lift/ })).toBeNull();
  });

  it('claims no lift of a cap that is gone otherwise', () => {
    show(project({ cap: { status: 'failed' } }));
    expect(page()).toMatch(/No cap holds this project\./);
    expect(page()).not.toMatch(/lifted/);
  });

  describe('a request that never reached the backend', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('says after a while to ask again, and stops watching', async () => {
      const user = userEvent.setup({
        advanceTimers: jest.advanceTimersByTime,
      });
      const { onWatch } = show(capped(), failing(new TypeError('offline')));
      await user.type(reason(), 'over');
      await user.click(button());
      await act(() => jest.advanceTimersByTimeAsync(10));
      expect(page()).toMatch(/Being checked/);
      await act(() => jest.advanceTimersByTimeAsync(119_000));
      expect(page()).toMatch(/Being checked/);
      await act(() => jest.advanceTimersByTimeAsync(2_000));
      expect(page()).not.toMatch(/Being checked/);
      expect(page()).toMatch(
        /still reads as in force, with no lift asked: the request may never have arrived\. Ask again\./,
      );
      expect(onWatch).toHaveBeenLastCalledWith(false);
      expect(button()).toBeEnabled();
    });

    it.each([
      ['a lift is under way', held({ status: 'lift_unconfirmed' }), false],
      ['the last read failed', capped(), true],
    ])('claims no lost request while %s', async (_n, now, stale) => {
      const user = userEvent.setup({
        advanceTimers: jest.advanceTimersByTime,
      });
      const onWatch = jest.fn();
      render(
        <TestApiProvider
          apis={[[gcpSpendApiRef, failing(new TypeError('offline'))]]}
        >
          <LiftCap
            project={now}
            settings={settings}
            onRefresh={async () => {}}
            onWatch={onWatch}
            stale={stale}
          />
        </TestApiProvider>,
      );
      await user.type(reason(), 'over');
      await user.click(screen.getByRole('button', { name: /[Ll]ift/ }));
      // Two steps: the timer is set once the answer is rendered.
      await act(() => jest.advanceTimersByTimeAsync(10));
      await act(() => jest.advanceTimersByTimeAsync(130_000));
      expect(page()).not.toMatch(/may never have arrived/);
      expect(onWatch).toHaveBeenLastCalledWith(true);
    });
  });

  // Every way a lift ends, and its words: nothing of another end, and nothing that still promises to ask.
  const FINISHED = 'The cap is lifted.';
  const RELEASED = 'Recorded as restored by hand: the provider was not called.';
  const PROMISES =
    /asks again|Ask again|it is followed|Being checked|under way|did not confirm/;
  const native = { provider: 'gcp-native-spend-cap' };
  const ask = async (name: string) => {
    await userEvent.type(reason(), 'x');
    await userEvent.click(screen.getByRole('button', { name }));
  };
  const underWayWithFinOps = () =>
    show(
      held({ status: 'lift_unconfirmed', pausedServices: ['Gemini API'] }),
      fakeApi(),
      { ...settings, canManage: true },
    );

  it.each([
    [
      'a lift this person asked',
      async () => {
        const t = show(held({ ...native, pausedServices: ['Gemini API'] }));
        await ask('Lift the cap');
        t.reread(ended(native));
      },
      [FINISHED, 'Resuming, within an hour: Gemini API.'],
      [RELEASED],
    ],
    [
      'a lift somebody else asked, or the job ended',
      async () => {
        show(ended({ outcome: 'running again: web' }));
      },
      [FINISHED, 'running again: web'],
      [RELEASED, 'Resuming'],
    ],
    [
      'a release this person asked',
      async () => {
        const t = underWayWithFinOps();
        await ask('Release: restored by hand');
        t.reread(ended({ released: true, outcome: 'web stays off.' }));
      },
      [FINISHED, RELEASED, 'web stays off.'],
      ['Resuming'],
    ],
    [
      'a release somebody else made',
      async () => {
        show(ended({ released: true, outcome: 'web stays off.' }));
      },
      [FINISHED, RELEASED, 'web stays off.'],
      ['Resuming'],
    ],
    [
      'a release with nothing known to be off',
      async () => {
        show(ended({ released: true }));
      },
      [FINISHED, RELEASED],
      ['Resuming'],
    ],
    [
      'a cap gone without a lift',
      async () => {
        show(project({ cap: { status: 'failed' } }));
      },
      ['No cap holds this project.'],
      ['lifted', RELEASED],
    ],
  ])('words the end of %s', async (_n, reach, says, never) => {
    await reach();
    for (const words of says) expect(page()).toContain(words);
    for (const words of never) expect(page()).not.toContain(words);
    expect(page()).not.toMatch(PROMISES);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('says next to Release that a cap raised meanwhile can apply again (#156)', () => {
    show(held({ status: 'lift_unconfirmed' }), fakeApi(), {
      ...settings,
      canManage: true,
    });
    expect(page()).toContain(
      'A cap raised since the lift was asked can apply again at the next run: ask to lift again first.',
    );
  });
});
