import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestApiProvider } from '@backstage/frontend-test-utils';
import {
  gcpSpendApiRef,
  GcpSpendApiError,
  GcpSpendApi,
} from '../api/GcpSpendClient';
import { ProjectSpendPage } from './ProjectSpendPage';
import { fakeApi, project, settings } from './testData';

function renderPage(api: GcpSpendApi) {
  return render(
    <TestApiProvider apis={[[gcpSpendApiRef, api]]}>
      <ProjectSpendPage />
    </TestApiProvider>,
  );
}

/** Picks an option of a library select. */
function choose(label: string, option: string | RegExp) {
  // fireEvent: a whole pointer sequence on each step takes the filter test past Jest's five seconds.
  // test: label is a literal of the test
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  fireEvent.click(screen.getByRole('button', { name: new RegExp(label) }));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

/** The footer's Close button (the header has one too). */
async function closeDrawer() {
  await userEvent.click(screen.getByText('Close', { selector: 'span' }));
}

describe('ProjectSpendPage', () => {
  it('shows the queue to who manages only, and reads it again on Refresh (#158)', async () => {
    const owner = fakeApi();
    const first = renderPage(owner);
    await screen.findByRole('grid');
    expect(screen.queryByText(/Requests to decide/)).toBeNull();
    expect(owner.listExceptions).not.toHaveBeenCalled();
    first.unmount();
    const finops = fakeApi({
      getSettings: jest.fn(async () => ({ ...settings, canManage: true })),
    });
    renderPage(finops);
    await screen.findByText('Requests to decide');
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(finops.listExceptions).toHaveBeenCalledTimes(2));
  });

  it('reads the queue again after a policy is saved in the drawer (#160)', async () => {
    const api = fakeApi({
      getSettings: jest.fn(async () => ({ ...settings, canManage: true })),
    });
    renderPage(api);
    await userEvent.click(
      await screen.findByRole('button', { name: /Configure/ }),
    );
    await userEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(api.listExceptions).toHaveBeenCalledTimes(2));
  });

  it('puts the queue of requests before the project list', async () => {
    renderPage(
      fakeApi({
        getSettings: jest.fn(async () => ({ ...settings, canManage: true })),
      }),
    );
    const queue = await screen.findByText('Requests to decide');
    const table = screen.getByRole('grid', { name: 'Project spend' });
    expect(queue.compareDocumentPosition(table)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('shows a loading state, then one row per project with spend, threshold, % bar, pacing, cap, sparkline and top services', async () => {
    renderPage(fakeApi());
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
    const row = await screen.findByRole('row', { name: /Demo A/ });
    const r = within(row);
    expect(r.getByText(/€50\.00/)).toBeInTheDocument();
    expect(r.getByText(/€200\.00/)).toBeInTheDocument();
    expect(r.getByRole('progressbar', { name: /25%/ })).toBeInTheDocument();
    expect(r.getByText('On track')).toBeInTheDocument();
    expect(r.getByText('Soft')).toBeInTheDocument();
    expect(
      r.getByRole('img', { name: /Demo A.*daily spend/ }),
    ).toBeInTheDocument();
    expect(r.getByText(/Service A/)).toBeInTheDocument();
    expect(r.getByText(/Service B/)).toBeInTheDocument();
  });

  // The secondary colour is under 4.5:1 on a hovered row, in both themes.
  it('keeps the text of the table rows in the primary colour', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [
            project({ thresholdIsDefault: true }),
            project({
              projectId: 'demo-project-002',
              displayName: 'Demo B',
              dailySpend: [],
            }),
          ],
        })),
      }),
    );
    await screen.findByRole('row', { name: /Demo A/ });
    const table = screen.getByRole('grid', { name: 'Project spend' });
    expect(within(table).getByText('No data')).toBeInTheDocument();
    expect(table.querySelector('[data-color="secondary"]')).toBeNull();
  });

  it('marks a threshold that comes from the environment default', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [
            project({
              policy: null,
              effectiveThreshold: 100,
              thresholdIsDefault: true,
            }),
          ],
        })),
      }),
    );
    const row = await screen.findByRole('row', { name: /Demo A/ });
    expect(within(row).getByText(/default/i)).toBeInTheDocument();
  });

  it('names the time zone of the figures', async () => {
    renderPage(fakeApi());
    expect(
      await screen.findByText(/counted in US Pacific time/),
    ).toBeInTheDocument();
  });

  it('shows the shadow-mode badge and a shadow cap badge when writes are simulated', async () => {
    const api = fakeApi({
      getSettings: jest.fn(async () => ({ ...settings, shadowMode: true })),
      listProjects: jest.fn(async () => ({
        periodKey: '2026-12',
        projects: [
          project({
            policy: { ...project().policy!, capMode: 'HARD' },
            hardCapMarginPct: 20,
          }),
        ],
      })),
    });
    renderPage(api);
    expect(await screen.findByText('Shadow mode')).toBeInTheDocument();
    expect(screen.getByText('Hard +20% (shadow)')).toBeInTheDocument();
  });

  it('shows in the list the recipients switched off and an amount changed outside Backstage', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [
            project({
              disableDefaultRecipients: true,
              budgetDifference: {
                google: '900 EUR',
                backstage: 200,
                currency: 'EUR',
              },
            }),
          ],
        })),
      }),
    );
    expect(
      await screen.findByText('default recipients off'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Google holds 900 EUR, changed outside/),
    ).toBeInTheDocument();
  });

  it('says that budgets are not written, and which configured entries match nothing', async () => {
    renderPage(
      fakeApi({
        getSettings: jest.fn(async () => ({
          ...settings,
          budgetProblems: ['gcpSpendProtection.budgets unknown key: adpot'],
          budgetUnmatched: ['demo-projcet-001'],
        })),
      }),
    );
    expect(await screen.findByText(/No budget is written/)).toHaveTextContent(
      'adpot',
    );
    expect(screen.getByText(/match no project/)).toHaveTextContent(
      'demo-projcet-001',
    );
  });

  it('shows FinOps the adopt lines of the budgets to name after an upgrade', async () => {
    renderPage(
      fakeApi({
        getSettings: jest.fn(async () => ({
          ...settings,
          budgetsToAdopt: [
            {
              projectId: 'demo-project-001',
              budget: 'billingAccounts/000000-000000-000000/budgets/old',
            },
          ],
        })),
      }),
    );
    const lines = await screen.findByLabelText('budgets.adopt lines');
    expect(lines.textContent).toBe(
      '- projectId: demo-project-001\n  budget: billingAccounts/000000-000000-000000/budgets/old',
    );
  });

  it('filters by environment, pacing and alert level', async () => {
    const api = fakeApi({
      listProjects: jest.fn(async () => ({
        periodKey: '2026-12',
        projects: [
          project(),
          project({
            projectId: 'demo-project-002',
            displayName: 'Demo B',
            environment: 'prod',
            alertLevel: 'CRITICAL',
            pacing: {
              indicator: 'CRITICAL',
              alert: true,
              spendRatio: 1.2,
              elapsedRatio: 0.3,
            },
          }),
        ],
      })),
    });
    renderPage(api);
    await screen.findByRole('row', { name: /Demo B/ });
    choose('Environment', 'prod');
    expect(screen.queryByRole('row', { name: /Demo A/ })).toBeNull();
    expect(screen.getByRole('row', { name: /Demo B/ })).toBeInTheDocument();
    choose('Environment', 'All');
    choose('Pacing', 'On track');
    expect(screen.queryByRole('row', { name: /Demo B/ })).toBeNull();
    choose('Pacing', 'All');
    choose('Alert level', 'Critical');
    expect(screen.queryByRole('row', { name: /Demo A/ })).toBeNull();
    expect(screen.getByRole('row', { name: /Demo B/ })).toBeInTheDocument();
  });

  it('explains an empty list', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [],
        })),
      }),
    );
    expect(await screen.findByText(/no project/i)).toBeInTheDocument();
  });

  it('explains a 403 without a retry', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => {
          throw new GcpSpendApiError(
            403,
            'FORBIDDEN',
            'gcp.spend.project.read is required',
          );
        }),
      }),
    );
    expect(await screen.findByText(/not allowed/i)).toBeInTheDocument();
    expect(screen.getByText(/gcp\.spend\.project\.read/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('on a 503 shows the error and a retry, never stale rows, and reloads on retry', async () => {
    const listProjects = jest
      .fn()
      .mockResolvedValueOnce({ periodKey: '2026-12', projects: [project()] })
      .mockRejectedValueOnce(
        new GcpSpendApiError(
          503,
          'UPSTREAM_UNAVAILABLE',
          'project access unavailable',
        ),
      )
      .mockResolvedValueOnce({
        periodKey: '2026-12',
        projects: [project({ displayName: 'Demo A2' })],
      });
    renderPage(fakeApi({ listProjects }));
    await screen.findByRole('row', { name: /Demo A/ });
    await userEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(await screen.findByText(/unavailable/i)).toBeInTheDocument();
    expect(screen.queryByRole('row', { name: /Demo A/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(
      await screen.findByRole('row', { name: /Demo A2/ }),
    ).toBeInTheDocument();
  });

  it('shows the budget sync state with the change request link, and a pending exception request', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [
            project({
              budgetSync: {
                status: 'AWAITING_MERGE',
                lastError: null,
                changeRequestUrl: 'https://git.example.com/cr/1',
              },
              pendingRequest: {
                id: 7,
                requestedThreshold: 900,
                requestedCapMode: 'SOFT',
                requesterEmail: 'dev@example.com',
                createdAt: '2026-12-01T00:00:00Z',
              },
            }),
          ],
        })),
      }),
    );
    const row = await screen.findByRole('row', { name: /Demo A/ });
    expect(
      within(row).getByRole('link', { name: /Waiting for merge/ }),
    ).toHaveAttribute('href', 'https://git.example.com/cr/1');
    expect(within(row).getByText(/request pending/i)).toBeInTheDocument();
  });

  it.each([
    ['with', 'https://git.example.com/cr/1'],
    ['without', null],
  ])(
    'shows the waiting reason as text %s a change request link (ADR 0006)',
    async (_c, url) => {
      renderPage(
        fakeApi({
          listProjects: jest.fn(async () => ({
            periodKey: '2026-12',
            projects: [
              project({
                budgetSync: {
                  status: 'PENDING',
                  lastError:
                    'waiting for the open change request https://git.example.com/cr/1 to be merged or closed',
                  changeRequestUrl: url,
                },
              }),
            ],
          })),
        }),
      );
      const row = await screen.findByRole('row', { name: /Demo A/ });
      expect(
        within(row).getByText(/waiting for the open change request/),
      ).toBeVisible();
      expect(within(row).getByText('Pending')).toBeInTheDocument();
      expect(
        within(row).getByRole('link', {
          name: 'https://git.example.com/cr/1',
        }),
      ).toHaveAttribute('href', 'https://git.example.com/cr/1');
    },
  );

  it('says in my requests that I decided my own', async () => {
    const mine = (id: number, ownDecision: boolean) => ({
      id,
      projectId: 'demo-project-001',
      requestedThreshold: 900,
      requestedCapMode: 'SOFT',
      requestedMarginPct: null,
      justification: 'launch',
      status: 'REJECTED' as const,
      decisionReason: `reason ${id}`,
      createdAt: '2026-12-01T00:00:00.000Z',
      decidedAt: '2026-12-02T00:00:00.000Z',
      ownDecision,
    });
    renderPage(
      fakeApi({
        listMyRequests: jest.fn(async () => [mine(1, true), mine(2, false)]),
      }),
    );
    const table = await screen.findByRole('grid', { name: 'My requests' });
    const cell = (reason: RegExp) => within(table).getByText(reason);
    expect(cell(/reason 1/)).toHaveTextContent('reason 1 Your own decision.');
    expect(cell(/reason 2/)).not.toHaveTextContent('Your own decision.');
  });

  it('lists my exception requests with their status and decision reason', async () => {
    renderPage(
      fakeApi({
        listMyRequests: jest.fn(async () => [
          {
            id: 3,
            projectId: 'demo-project-001',
            requestedThreshold: 900,
            requestedCapMode: 'SOFT',
            requestedMarginPct: null,
            justification: 'launch',
            status: 'REJECTED' as const,
            decisionReason: 'not this month',
            createdAt: '2026-12-01T00:00:00Z',
            decidedAt: '2026-12-02T00:00:00Z',
          },
        ]),
      }),
    );
    const section = await screen.findByRole('region', { name: /my requests/i });
    expect(within(section).getByText('Rejected')).toBeInTheDocument();
    expect(within(section).getByText('€900.00 (Soft)')).toBeInTheDocument();
    expect(within(section).getByText(/not this month/)).toBeInTheDocument();
  });

  it('says alert levels in words, and an unknown status as it is (#104)', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [
            project({
              alertLevel: 'WARNING',
              openAlerts: 2,
              budgetSync: {
                status: 'SOMETHING_NEW',
                lastError: null,
                changeRequestUrl: null,
              },
            }),
          ],
        })),
      }),
    );
    const row = await screen.findByRole('row', { name: /Demo A/ });
    expect(
      within(row).getByText('2 open alerts (Warning)'),
    ).toBeInTheDocument();
    expect(within(row).getByText('SOMETHING_NEW')).toBeInTheDocument();
  });

  it('reloads quietly after a save (rows stay on screen), and a failed reload still shows the error', async () => {
    let failNext = false;
    let releaseReload: () => void = () => {};
    const api = fakeApi({
      listProjects: jest.fn(async () => {
        if (!failNext) return { periodKey: '2026-12', projects: [project()] };
        await new Promise<void>(r => {
          releaseReload = r;
        });
        throw new GcpSpendApiError(503, 'UPSTREAM_UNAVAILABLE', 'export down');
      }),
    });
    renderPage(api);
    const row = await screen.findByRole('row', { name: /Demo A/ });
    await userEvent.click(
      within(row).getByRole('button', { name: /configure/i }),
    );
    failNext = true;
    await userEvent.click(screen.getByRole('button', { name: /^save$/i }));
    // While the reload runs, the rows stay (no loading screen).
    expect(screen.queryByText(/loading/i)).toBeNull();
    expect(
      screen.getByRole('row', { name: /Demo A/, hidden: true }),
    ).toBeInTheDocument();
    await act(async () => releaseReload());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /unavailable.*export down/i,
    );
  });

  // A column of its own, last of ten, is outside the visible table at 1280 px beside a side navigation (#104).
  it('puts Configure under the project name, in the first column', async () => {
    renderPage(fakeApi());
    const row = await screen.findByRole('row', { name: /Demo A/ });
    expect(
      within(within(row).getByRole('rowheader')).getByRole('button', {
        name: 'Configure Demo A',
      }),
    ).toBeInTheDocument();
    const table = screen.getByRole('grid', { name: 'Project spend' });
    expect(
      within(table).queryByRole('columnheader', { name: 'Actions' }),
    ).toBeNull();
  });

  // An environment is a configuration key: one spelled like a status keeps its spelling.
  it('lists the environment names as they are configured', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [project({ environment: 'NONE' })],
        })),
      }),
    );
    await screen.findByRole('row', { name: /Demo A/ });
    fireEvent.click(screen.getByRole('button', { name: /Environment/ }));
    expect(screen.getByRole('option', { name: 'NONE' })).toBeInTheDocument();
  });

  // The configured default is EUR (testData).
  it('writes a requested amount in the currency of the project policy, before the default one', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [
            project({ policy: { ...project().policy!, currency: 'USD' } }),
          ],
        })),
        listMyRequests: jest.fn(async () => [
          {
            id: 3,
            projectId: 'demo-project-001',
            requestedThreshold: 900,
            requestedCapMode: 'SOFT',
            requestedMarginPct: null,
            justification: 'launch',
            status: 'PENDING' as const,
            decisionReason: null,
            createdAt: '2026-12-01T00:00:00Z',
            decidedAt: null,
          },
        ]),
      }),
    );
    const section = await screen.findByRole('region', { name: /my requests/i });
    expect(within(section).getByText('$900.00 (Soft)')).toBeInTheDocument();
  });

  it('offers Configure only on projects the user may configure, and opens the drawer', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [
            project(),
            project({
              projectId: 'demo-project-003',
              displayName: 'Demo R',
              accessLevel: 'read',
            }),
          ],
        })),
      }),
    );
    const readRow = await screen.findByRole('row', { name: /Demo R/ });
    expect(
      within(readRow).queryByRole('button', { name: /configure/i }),
    ).toBeNull();
    await userEvent.click(
      within(screen.getByRole('row', { name: /Demo A/ })).getByRole('button', {
        name: /configure/i,
      }),
    );
    expect(screen.getByRole('dialog', { name: /Demo A/ })).toBeInTheDocument();

    // Closing gives the focus back to the button that opened the drawer.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Configure Demo A' }),
      ).toHaveFocus(),
    );
  });

  it('reloads the list after a save, keeping the drawer and its result open', async () => {
    const api = fakeApi();
    renderPage(api);
    await userEvent.click(
      within(await screen.findByRole('row', { name: /Demo A/ })).getByRole(
        'button',
        { name: /configure/i },
      ),
    );
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      /saved/i,
    );
    expect(api.listProjects).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('never renders a non-http change request link', async () => {
    renderPage(
      fakeApi({
        listProjects: jest.fn(async () => ({
          periodKey: '2026-12',
          projects: [
            project({
              budgetSync: {
                status: 'AWAITING_MERGE',
                lastError: null,
                changeRequestUrl: ['javascript', 'alert(1)'].join(':'),
              },
            }),
          ],
        })),
      }),
    );
    const row = await screen.findByRole('row', { name: /Demo A/ });
    expect(within(row).queryByRole('link')).toBeNull();
    expect(within(row).getByText('Waiting for merge')).toBeInTheDocument();
  });

  it('keeps the newest load when an older one answers last (reload after a save, then Refresh)', async () => {
    let releaseHeld: (v: unknown) => void = () => {};
    const listProjects = jest
      .fn()
      .mockResolvedValueOnce({ periodKey: '2026-12', projects: [project()] })
      .mockImplementationOnce(
        () =>
          new Promise(r => {
            releaseHeld = r;
          }),
      )
      .mockResolvedValueOnce({
        periodKey: '2026-12',
        projects: [project({ displayName: 'Newest' })],
      });
    renderPage(fakeApi({ listProjects }));
    await userEvent.click(
      within(await screen.findByRole('row', { name: /Demo A/ })).getByRole(
        'button',
        { name: /configure/i },
      ),
    );
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(listProjects).toHaveBeenCalledTimes(2));
    await closeDrawer();
    await userEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(
      await screen.findByRole('row', { name: /Newest/ }),
    ).toBeInTheDocument();
    await act(async () => {
      releaseHeld({
        periodKey: '2026-12',
        projects: [project({ displayName: 'Stale' })],
      });
    });
    expect(screen.queryByRole('row', { name: /Stale/ })).toBeNull();
    expect(screen.getByRole('row', { name: /Newest/ })).toBeInTheDocument();
  });
});

describe('ProjectSpendPage and a hard cap that stopped something (#149)', () => {
  const stopped = (over = {}) =>
    project({
      cap: { status: 'enforced', provider: 'reversible-workload-stop' },
      lift: { allowed: true },
      ...over,
    });
  const running = () => project({ cap: { status: 'lifted' } });
  const listing = (read: () => ReturnType<typeof project>[]) =>
    jest.fn(async () => ({ periodKey: '2026-12', projects: read() }));
  const section = () => screen.getByRole('region', { name: 'Hard caps' });
  const row = () => screen.getByRole('row', { name: /Demo A/ });
  const ask = async () => {
    await userEvent.type(
      within(section()).getByRole('textbox', { name: /Why lift it/ }),
      'over',
    );
    await userEvent.click(
      within(section()).getByRole('button', { name: 'Lift the cap' }),
    );
  };

  it('puts it first on the page, before the filters and the table', async () => {
    renderPage(fakeApi({ listProjects: listing(() => [stopped()]) }));
    const table = await screen.findByRole('grid', { name: 'Project spend' });
    expect(
      within(section()).getByRole('heading', { name: 'Demo A' }),
    ).toBeInTheDocument();
    const filter = screen.getByRole('button', { name: /Environment/ });
    for (const later of [filter, table]) {
      expect(section().compareDocumentPosition(later)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    }
  });

  it('shows no such section while nothing is stopped', async () => {
    renderPage(fakeApi());
    await screen.findByRole('row', { name: /Demo A/ });
    expect(screen.queryByRole('region', { name: 'Hard caps' })).toBeNull();
  });

  it('is shown whatever the filters hide', async () => {
    renderPage(fakeApi({ listProjects: listing(() => [stopped()]) }));
    await screen.findByRole('row', { name: /Demo A/ });
    choose('Alert level', 'Critical');
    expect(screen.queryByRole('row', { name: /Demo A/ })).toBeNull();
    expect(section()).toBeInTheDocument();
  });

  // The first column is the one a narrow screen shows.
  it('says it in the first cell of the row, with a way to the button', async () => {
    renderPage(fakeApi({ listProjects: listing(() => [stopped()]) }));
    await screen.findByRole('row', { name: /Demo A/ });
    const first = within(row()).getByRole('rowheader');
    expect(first).toHaveTextContent('Stopped by a hard cap');
    await userEvent.click(
      within(first).getByRole('button', { name: 'Lift the cap of Demo A' }),
    );
    expect(
      within(section()).getByRole('textbox', { name: /Why lift it/ }),
    ).toHaveFocus();
  });

  it('leads someone who may not lift to who can', async () => {
    renderPage(
      fakeApi({
        listProjects: listing(() => [
          stopped({ lift: { allowed: false, finopsOnly: true } }),
        ]),
      }),
    );
    await screen.findByRole('row', { name: /Demo A/ });
    expect(row()).toHaveTextContent('Lifting the cap: FinOps only.');
    await userEvent.click(
      within(row()).getByRole('button', { name: 'See the cap of Demo A' }),
    );
    expect(
      within(section()).getByRole('heading', { name: 'Demo A' }),
    ).toHaveFocus();
  });

  it('keeps telling the end of a lift once nothing holds the project', async () => {
    let now = stopped();
    renderPage(
      fakeApi({
        listProjects: listing(() => [now]),
        liftCap: jest.fn(async () => {
          now = running();
          return { cap: { status: 'lifted' as const } };
        }),
      }),
    );
    await screen.findByRole('row', { name: /Demo A/ });
    await ask();
    expect(
      await within(section()).findByText('The cap is lifted.'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(
        within(section()).getByText('The cap is lifted.'),
      ).toBeInTheDocument(),
    );
  });

  it('shows Release once a lift failed, without a reload by hand', async () => {
    let now = stopped();
    renderPage(
      fakeApi({
        getSettings: jest.fn(async () => ({ ...settings, canManage: true })),
        listProjects: listing(() => [now]),
        liftCap: jest.fn(async () => {
          now = stopped({ cap: { status: 'lift_unconfirmed' } });
          throw new GcpSpendApiError(502, 'UPSTREAM_ERROR', 'no');
        }),
      }),
    );
    await screen.findByRole('row', { name: /Demo A/ });
    expect(screen.queryByRole('button', { name: /Release/ })).toBeNull();
    await ask();
    expect(
      await screen.findByRole('button', { name: 'Release: restored by hand' }),
    ).toBeInTheDocument();
    expect(row()).toHaveTextContent('lift not confirmed');
    expect(row()).not.toHaveTextContent('capped');
  });

  describe('followed by itself', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    const pass = (seconds: number) =>
      act(() => jest.advanceTimersByTimeAsync(seconds * 1000));

    it('reads again while a lift is under way, to its end, and then stops', async () => {
      let now = stopped({ cap: { status: 'lift_unconfirmed' } });
      const listProjects = listing(() => [now]);
      renderPage(fakeApi({ listProjects }));
      await pass(1);
      expect(listProjects).toHaveBeenCalledTimes(1);
      await pass(15);
      expect(listProjects).toHaveBeenCalledTimes(2);
      now = running();
      await pass(15);
      expect(within(section()).getByText('The cap is lifted.')).toBeVisible();
      await pass(60);
      expect(listProjects).toHaveBeenCalledTimes(3);
    });

    it('does not read again for a cap nobody is lifting', async () => {
      const listProjects = listing(() => [stopped()]);
      renderPage(fakeApi({ listProjects }));
      await pass(1);
      await pass(60);
      expect(listProjects).toHaveBeenCalledTimes(1);
    });

    const hidden = (is: boolean) =>
      act(async () => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => (is ? 'hidden' : 'visible'),
        });
        document.dispatchEvent(new Event('visibilitychange'));
        await jest.advanceTimersByTimeAsync(0);
      });
    const underWay = () => [
      stopped({ cap: { status: 'lift_unconfirmed' as const } }),
    ];

    it('does not read in a hidden tab, and reads at once when it is shown', async () => {
      const listProjects = listing(underWay);
      renderPage(fakeApi({ listProjects }));
      await pass(1);
      await hidden(true);
      await pass(3600);
      expect(listProjects).toHaveBeenCalledTimes(1);
      await hidden(false);
      expect(listProjects).toHaveBeenCalledTimes(2);
      await pass(15);
      expect(listProjects).toHaveBeenCalledTimes(3);
    });

    it('reads less often after five minutes, and often again on Refresh', async () => {
      const listProjects = listing(underWay);
      renderPage(fakeApi({ listProjects }));
      await pass(1);
      for (let i = 0; i < 20; i++) await pass(15);
      expect(listProjects).toHaveBeenCalledTimes(21);
      for (let i = 0; i < 19; i++) await pass(15);
      expect(listProjects).toHaveBeenCalledTimes(21);
      await pass(15);
      expect(listProjects).toHaveBeenCalledTimes(22);
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await pass(1);
      expect(listProjects).toHaveBeenCalledTimes(23);
      await pass(15);
      expect(listProjects).toHaveBeenCalledTimes(24);
    });

    it('keeps the page when a read fails, says it may be old, and goes on', async () => {
      let down = false;
      renderPage(
        fakeApi({
          listProjects: listing(() => {
            if (down) throw new Error('down');
            return [stopped({ cap: { status: 'lift_unconfirmed' } })];
          }),
        }),
      );
      await pass(1);
      down = true;
      await pass(15);
      expect(section()).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(
        /could not be read again.*may be old/,
      );
      down = false;
      await pass(15);
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe('the focus at the end of a lift', () => {
    const run = async () => {
      let now = stopped();
      renderPage(
        fakeApi({
          listProjects: listing(() => [now]),
          liftCap: jest.fn(async () => {
            now = running();
            return { cap: { status: 'lifted' as const } };
          }),
        }),
      );
      await screen.findByRole('row', { name: /Demo A/ });
    };

    it('goes to what was said, when the button that had it is gone', async () => {
      await run();
      await ask();
      const end = await within(section()).findByText('The cap is lifted.');
      await waitFor(() => expect(document.activeElement).toContainElement(end));
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  describe('many stopped projects', () => {
    const many = (n: number) => () =>
      Array.from({ length: n }, (_, i) =>
        stopped({ projectId: `p-${i}`, displayName: `Demo ${i}` }),
      );
    const forms = () =>
      within(section()).queryAllByRole('textbox', { name: /Why lift it/ });

    it('shows each form up to three', async () => {
      renderPage(fakeApi({ listProjects: listing(many(3)) }));
      await screen.findByRole('grid');
      expect(forms()).toHaveLength(3);
    });

    it('folds them from four on, in a box of bounded height, and opens the one asked for', async () => {
      // Role queries walk the whole page: with 40 cards they took over 3 s, and past 5 s on a loaded machine.
      renderPage(fakeApi({ listProjects: listing(many(8)) }));
      await screen.findByRole('grid');
      expect(forms()).toHaveLength(0);
      const box = within(section()).getByRole('list');
      expect(box.style.maxHeight).toBe('60vh');
      expect(box.style.overflowY).toBe('auto');
      const toggle = within(section()).getByRole('button', {
        name: 'Show the cap of Demo 7',
      });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await userEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(forms()).toHaveLength(1);
      await userEvent.type(forms()[0], 'kept');
      await userEvent.click(toggle);
      expect(forms()).toHaveLength(0);
      await userEvent.click(toggle);
      expect(forms()[0]).toHaveValue('kept');
    });

    it('opens it from its row and puts the focus on the reason', async () => {
      renderPage(fakeApi({ listProjects: listing(many(4)) }));
      await screen.findByRole('grid');
      await userEvent.click(
        screen.getByRole('button', { name: 'Lift the cap of Demo 2' }),
      );
      await waitFor(() => expect(forms()[0]).toHaveFocus());
      expect(forms()).toHaveLength(1);
    });
  });
});
