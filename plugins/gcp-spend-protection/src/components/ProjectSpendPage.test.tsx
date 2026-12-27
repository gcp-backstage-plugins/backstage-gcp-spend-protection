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
