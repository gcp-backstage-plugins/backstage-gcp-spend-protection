import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestApiProvider } from '@backstage/frontend-test-utils';
import {
  gcpSpendApiRef,
  GcpSpendApiError,
  GcpSpendApi,
} from '../api/GcpSpendClient';
import {
  pressKey,
  pressWhilePending,
} from '../__testUtils__/pressWhilePending';
import type { ProjectSpend, SpendSettings } from '../api/types';
import { PolicyDrawer } from './PolicyDrawer';
import { fakeApi, project, settings } from './testData';

function renderDrawer(
  api: GcpSpendApi,
  p: ProjectSpend = project(),
  onSaved = jest.fn(),
  s: SpendSettings = settings,
) {
  render(
    <TestApiProvider apis={[[gcpSpendApiRef, api]]}>
      <PolicyDrawer
        project={p}
        settings={s}
        onClose={jest.fn()}
        onSaved={onSaved}
      />
    </TestApiProvider>,
  );
  return { onSaved };
}

async function setThreshold(v: string) {
  const input = screen.getByLabelText(/monthly threshold/i);
  await userEvent.clear(input);
  await userEvent.type(input, v);
}

/** Picks an option of a library select. */
function choose(label: string, option: string | RegExp) {
  // fireEvent: a whole pointer sequence on each step takes the filter test past Jest's five seconds.
  // test: label is a literal of the test
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  fireEvent.click(screen.getByRole('button', { name: new RegExp(label) }));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

/** The options the cap mode offers. */
async function openCapModes() {
  await userEvent.click(screen.getByRole('button', { name: /Cap mode/ }));
}

describe('PolicyDrawer', () => {
  it('closes on Escape', async () => {
    const onClose = jest.fn();
    render(
      <TestApiProvider apis={[[gcpSpendApiRef, fakeApi()]]}>
        <PolicyDrawer
          project={project()}
          settings={settings}
          onClose={onClose}
          onSaved={jest.fn()}
        />
      </TestApiProvider>,
    );
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    ['refused by a guardrail (422)', new GcpSpendApiError(422, 'X', 'refused')],
    ['with a pending request (409)', new GcpSpendApiError(409, 'X', 'pending')],
  ])(
    'keeps the focus on Save while the call runs, %s: one save, and Escape closes',
    async (_, failure) => {
      const api = fakeApi();
      const onClose = jest.fn();
      render(
        <TestApiProvider apis={[[gcpSpendApiRef, api]]}>
          <PolicyDrawer
            project={project()}
            settings={settings}
            onClose={onClose}
            onSaved={jest.fn()}
          />
        </TestApiProvider>,
      );
      await pressWhilePending(
        screen.getByRole('button', { name: /save/i }),
        api.updatePolicy as jest.Mock,
        failure,
      );
      expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
      pressKey('Escape');
      expect(onClose).toHaveBeenCalled();
    },
  );

  it('stays open on a click outside', async () => {
    const onClose = jest.fn();
    render(
      <TestApiProvider apis={[[gcpSpendApiRef, fakeApi()]]}>
        <PolicyDrawer
          project={project()}
          settings={settings}
          onClose={onClose}
          onSaved={jest.fn()}
        />
      </TestApiProvider>,
    );
    await userEvent.click(document.querySelector('.bui-DialogOverlay')!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(['margin', 'mode'])(
    'asks for the hard-cap confirmation again after a change of %s',
    async change => {
      renderDrawer(fakeApi());
      choose('Cap mode', /hard/i);
      const confirmation = () => screen.getByLabelText(/I understand/i);
      await userEvent.click(confirmation());
      expect(confirmation()).toBeChecked();
      if (change === 'margin') {
        await userEvent.type(screen.getByLabelText(/margin \(%\)/i), '5');
      } else {
        choose('Cap mode', /soft/i);
        choose('Cap mode', /hard/i);
      }
      expect(confirmation()).not.toBeChecked();
      expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
    },
  );

  it('does not save a hard cap whose margin is not a whole number, even confirmed', async () => {
    renderDrawer(fakeApi());
    choose('Cap mode', /hard/i);
    const margin = screen.getByLabelText(/margin \(%\)/i);
    await userEvent.clear(margin);
    await userEvent.type(margin, '2.');
    expect(margin).toHaveAccessibleDescription(/whole number/);
    await userEvent.click(screen.getByLabelText(/I understand/i));
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
  });

  it('says why a margin too large to represent is not saved', () => {
    renderDrawer(fakeApi());
    choose('Cap mode', /hard/i);
    const margin = screen.getByLabelText(/margin \(%\)/i);
    fireEvent.change(margin, { target: { value: '9'.repeat(400) } });
    expect(margin).toHaveAccessibleDescription(/margin is too large/);
  });

  it.each([
    ['0', /amount above 0/],
    ['9'.repeat(400), /too large/],
    ['1,000', /amount in digits/],
  ])('says at the field why %.6s is not saved', (text, message) => {
    renderDrawer(fakeApi());
    const field = screen.getByLabelText(/monthly threshold/i);
    fireEvent.change(field, { target: { value: text } });
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(field).toHaveAccessibleDescription(message);
    expect(field).toHaveAccessibleDescription(/Self-service between/);
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
  });

  it('links a guardrail refusal to the threshold', async () => {
    const api = fakeApi({
      updatePolicy: jest.fn(async () => {
        throw new GcpSpendApiError(422, 'POLICY_REJECTED', 'refused', {
          reason: 'below_minimum',
        });
      }),
    });
    renderDrawer(api);
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    await screen.findByText(/below the minimum/i);
    expect(
      screen.getByLabelText(/monthly threshold/i),
    ).toHaveAccessibleDescription(/below the minimum/i);
  });

  it('names a stored hard cap that is no longer offered', () => {
    renderDrawer(
      fakeApi(),
      project({
        environment: 'prod',
        policy: { ...project().policy!, capMode: 'HARD' },
      }),
    );
    expect(screen.getByRole('button', { name: /Cap mode/ })).toHaveTextContent(
      'Hard (current mode, not offered here)',
    );
  });

  it.each(['0x10', '-5'])('does not save %s as an amount', async text => {
    renderDrawer(fakeApi());
    await setThreshold(text);
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
  });

  it('says at the field that a hard-cap margin must be a whole number', async () => {
    renderDrawer(fakeApi());
    choose('Cap mode', /hard/i);
    const margin = screen.getByLabelText(/margin \(%\)/i);
    await userEvent.clear(margin);
    await userEvent.type(margin, '2.5');
    expect(screen.getByText('Enter a whole number.')).toBeInTheDocument();
  });

  it('says at the field that a threshold must be digits, and does not save it', async () => {
    renderDrawer(fakeApi());
    await setThreshold('1,000');
    expect(screen.getByRole('alert')).toHaveTextContent(/amount in digits/);
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
  });

  it('is a dialog named after the project, prefilled with the current policy', () => {
    renderDrawer(fakeApi());
    expect(screen.getByRole('dialog', { name: /Demo A/ })).toBeInTheDocument();
    expect(screen.getByLabelText(/monthly threshold/i)).toHaveValue('200');
    expect(screen.getByLabelText(/pacing alerts/i)).toBeChecked();
    expect(
      screen.getByText(/between €10\.00 and €500\.00/),
    ).toBeInTheDocument();
  });

  it('applies a change within the guardrails and reports that the budget is being synced', async () => {
    const api = fakeApi();
    const { onSaved } = renderDrawer(api);
    await setThreshold('300');
    await userEvent.click(screen.getByLabelText(/pacing alerts/i));
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(api.updatePolicy).toHaveBeenCalledWith('demo-project-001', {
      monthlyThreshold: 300,
      capMode: 'SOFT',
      pacingEnabled: false,
    });
    expect(await screen.findByRole('status')).toHaveTextContent(
      /saved.*budget/i,
    );
    expect(onSaved).toHaveBeenCalled();
  });

  it('asks for a justification above the self-service ceiling and sends an exception request', async () => {
    const api = fakeApi({
      updatePolicy: jest.fn(async () => ({
        outcome: 'exception_requested' as const,
        requestId: 9,
        ceiling: 500,
      })),
    });
    renderDrawer(api);
    expect(screen.queryByLabelText(/justification/i)).toBeNull();
    await setThreshold('800');
    expect(
      screen.getByText(/above the self-service ceiling/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /request exception/i }),
    ).toBeDisabled();
    await userEvent.type(
      screen.getByLabelText(/justification/i),
      'product launch',
    );
    await userEvent.click(
      screen.getByRole('button', { name: /request exception/i }),
    );
    expect(api.updatePolicy).toHaveBeenCalledWith(
      'demo-project-001',
      expect.objectContaining({
        monthlyThreshold: 800,
        justification: 'product launch',
      }),
    );
    expect(await screen.findByRole('status')).toHaveTextContent(/FinOps/);
  });

  it('offers the hard cap only where the environment allows it', async () => {
    renderDrawer(fakeApi(), project({ environment: 'prod' }));
    await openCapModes();
    expect(screen.getByRole('option', { name: /soft/i })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /hard/i })).toBeNull();
  });

  it.each([
    ['says nothing enforces it', undefined, /not enforced today/i],
    [
      'says why',
      { enforced: false, reason: 'provider_unavailable' },
      /not enforced today: .*provider is not available/i,
    ],
  ] as const)('a hard cap: %s', (_name, hardCapEnforcement, text) => {
    renderDrawer(fakeApi(), project(), jest.fn(), {
      ...settings,
      hardCapEnforcement,
    });
    choose('Cap mode', /hard/i);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
  });

  it('a hard cap that is enforced is described without that warning', () => {
    renderDrawer(fakeApi(), project(), jest.fn(), {
      ...settings,
      hardCapEnforcement: { enforced: true },
    });
    choose('Cap mode', /hard/i);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/not enforced/i);
  });

  it('shows the hard-cap impact with threshold x (1 + margin) and requires the confirmation', async () => {
    const api = fakeApi();
    renderDrawer(api);
    choose('Cap mode', /hard/i);
    const margin = screen.getByLabelText(/margin/i);
    expect(margin).toHaveValue('10');
    await userEvent.clear(margin);
    await userEvent.type(margin, '25');
    expect(screen.getByRole('alert')).toHaveTextContent(/€250\.00/);
    expect(screen.getByRole('alert')).toHaveTextContent(
      /project total is not capped/i,
    );
    const save = screen.getByRole('button', { name: /save/i });
    expect(save).toBeDisabled();
    await userEvent.click(screen.getByLabelText(/I understand/i));
    await userEvent.click(save);
    expect(api.updatePolicy).toHaveBeenCalledWith('demo-project-001', {
      monthlyThreshold: 200,
      capMode: 'HARD',
      hardCapMarginPct: 25,
      hardCapConfirmed: true,
      pacingEnabled: true,
    });
  });

  it('shows a guardrail refusal (422) next to the threshold', async () => {
    const api = fakeApi({
      updatePolicy: jest.fn(async () => {
        throw new GcpSpendApiError(422, 'POLICY_REJECTED', 'refused', {
          reason: 'below_minimum',
        });
      }),
    });
    renderDrawer(api);
    await setThreshold('5');
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(await screen.findByText(/below the minimum/i)).toBeInTheDocument();
  });

  it('says when another exception request is already pending (409)', async () => {
    const api = fakeApi({
      updatePolicy: jest.fn(async () => {
        throw new GcpSpendApiError(
          409,
          'REQUEST_PENDING',
          'another exception request is pending',
          { requestId: 1 },
        );
      }),
    });
    renderDrawer(api);
    await setThreshold('800');
    await userEvent.type(screen.getByLabelText(/justification/i), 'x');
    await userEvent.click(
      screen.getByRole('button', { name: /request exception/i }),
    );
    expect(
      await screen.findByText(/another exception request is pending/i),
    ).toBeInTheDocument();
  });

  it('refuses to edit a project whose environment has no policy', () => {
    renderDrawer(fakeApi(), project({ environment: 'unknown' }));
    expect(screen.getByText(/no policy/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
  });

  describe('FinOps (gcp.spend.admin.manage) decides as the backend does, not by the project access level', () => {
    const adminOnly: SpendSettings = {
      ...settings,
      environments: {
        dev: {
          ...settings.environments.dev,
          allowedCapModes: 'hard_admin_only',
        },
      },
    };
    const hardOption = () => screen.queryByRole('option', { name: /hard/i });

    it('a FinOps admin saves above the ceiling directly: no exception request, no justification', async () => {
      const api = fakeApi();
      renderDrawer(api, project(), jest.fn(), { ...settings, canManage: true });
      await setThreshold('800');
      expect(screen.queryByLabelText(/justification/i)).toBeNull();
      expect(
        screen.queryByRole('button', { name: /request exception/i }),
      ).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: /save/i }));
      expect(api.updatePolicy).toHaveBeenCalledWith('demo-project-001', {
        monthlyThreshold: 800,
        capMode: 'SOFT',
        pacingEnabled: true,
      });
    });

    it('hard_admin_only: offered to FinOps whatever its project access, never to a project admin without the permission', async () => {
      renderDrawer(
        fakeApi(),
        project({ accessLevel: 'configure' }),
        jest.fn(),
        { ...adminOnly, canManage: true },
      );
      await openCapModes();
      expect(hardOption()).not.toBeNull();
    });

    it('hard_admin_only: a gcp-core project admin without gcp.spend.admin.manage sees no hard cap', async () => {
      renderDrawer(fakeApi(), project({ accessLevel: 'admin' }), jest.fn(), {
        ...adminOnly,
        canManage: false,
      });
      await openCapModes();
      expect(hardOption()).toBeNull();
    });
  });
});

describe('PolicyDrawer alert contacts', () => {
  const withContacts: SpendSettings = {
    ...settings,
    alertContacts: {
      enabled: true,
      allowedDomains: ['example.com'],
      max: 5,
    },
  };
  const field = () => screen.getByLabelText(/alert contacts/i);
  const save = () =>
    userEvent.click(screen.getByRole('button', { name: /save/i }));

  it('sends the typed addresses, one per line or comma separated', async () => {
    const api = fakeApi();
    renderDrawer(api, project({ alertContacts: [] }), jest.fn(), withContacts);
    await userEvent.type(
      field(),
      'ana@example.com, bob@example.com{Enter}{Enter}',
    );
    await save();
    expect(api.updatePolicy).toHaveBeenCalledWith(
      'demo-project-001',
      expect.objectContaining({
        alertContacts: ['ana@example.com', 'bob@example.com'],
      }),
    );
  });

  it('leaves the contacts out of the change when they were not edited', async () => {
    const api = fakeApi();
    renderDrawer(
      api,
      project({
        alertContacts: [{ email: 'ana@example.com', state: 'ACTIVE' }],
      }),
      jest.fn(),
      withContacts,
    );
    expect(field()).toHaveValue('ana@example.com');
    await save();
    expect(api.updatePolicy.mock.calls[0][1]).not.toHaveProperty(
      'alertContacts',
    );
  });

  it('says which addresses receive nothing', () => {
    renderDrawer(
      fakeApi(),
      project({
        alertContacts: [
          { email: 'ana@example.com', state: 'UNVERIFIED' },
          { email: 'bob@example.com', state: 'DISABLED' },
        ],
      }),
      jest.fn(),
      withContacts,
    );
    expect(
      screen.getByText(/ana@example.com.*not verified/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/bob@example.com.*disabled/i)).toBeInTheDocument();
  });

  it('shows the refusal of the backend at the field', async () => {
    const api = fakeApi({
      updatePolicy: jest.fn(async () => {
        throw new GcpSpendApiError(
          400,
          'INVALID_REQUEST',
          'alertContacts: address 1 is not of an accepted domain',
          { field: 'alertContacts' },
        );
      }),
    });
    renderDrawer(api, project({ alertContacts: [] }), jest.fn(), withContacts);
    await userEvent.type(field(), 'a@other.test');
    await save();
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(
      screen.getByText('address 1 is not of an accepted domain'),
    ).toBeInTheDocument();
  });

  it.each([
    ['the configuration offers none', settings, []],
    ['the caller may not see them', withContacts, undefined],
  ])('has no contact field when %s', (_, s, alertContacts) => {
    renderDrawer(fakeApi(), project({ alertContacts }), jest.fn(), s);
    expect(screen.queryByLabelText(/alert contacts/i)).not.toBeInTheDocument();
  });
});

describe('PolicyDrawer existing channels and default recipients', () => {
  const admin: SpendSettings = {
    ...settings,
    canManage: true,
    alertContacts: { enabled: true, allowedDomains: ['example.com'], max: 5 },
  };
  const owner: SpendSettings = { ...admin, canManage: false };
  const TEAM = 'projects/demo-project-001/notificationChannels/team';
  const channels = () =>
    screen.getByLabelText(/existing notification channel/i);
  const off = () =>
    screen.queryByRole('checkbox', { name: /stop e-mailing the billing/i });
  const save = () =>
    userEvent.click(screen.getByRole('button', { name: /save/i }));
  const stored = {
    alertContacts: [],
    alertChannels: [],
    disableDefaultRecipients: false,
    defaultRecipientsDisabled: false,
  };

  it('sends the channel names, and the switch for FinOps, only once edited', async () => {
    const api = fakeApi();
    renderDrawer(api, project(stored), jest.fn(), admin);
    await userEvent.type(channels(), TEAM);
    await userEvent.click(off()!);
    await save();
    expect(api.updatePolicy).toHaveBeenCalledWith(
      'demo-project-001',
      expect.objectContaining({
        alertChannels: [TEAM],
        disableDefaultRecipients: true,
      }),
    );
  });

  it('sends neither when they were not edited', async () => {
    const api = fakeApi();
    renderDrawer(
      api,
      project({ ...stored, alertChannels: [{ name: TEAM, state: 'ACTIVE' }] }),
      jest.fn(),
      admin,
    );
    expect(channels()).toHaveValue(TEAM);
    await save();
    const [, change] = api.updatePolicy.mock.calls[0];
    expect(change).not.toHaveProperty('alertChannels');
    expect(change).not.toHaveProperty('disableDefaultRecipients');
  });

  it('gives the owner the switch, and says what is lost with it (question 8)', () => {
    renderDrawer(
      fakeApi(),
      project({
        ...stored,
        disableDefaultRecipients: true,
        defaultRecipientsDisabled: true,
      }),
      jest.fn(),
      owner,
    );
    expect(off()).toBeInTheDocument();
    expect(
      screen.getByText(/billing account administrators.*do not receive/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /no billing administrator will be told by e-mail when this project overspends/i,
      ),
    ).toBeInTheDocument();
  });

  it('sends the switch an owner turned on', async () => {
    const api = fakeApi();
    renderDrawer(
      api,
      project({
        ...stored,
        alertContacts: [{ email: 'ana@example.com', state: 'ACTIVE' }],
      }),
      jest.fn(),
      owner,
    );
    await userEvent.click(off()!);
    await save();
    expect(api.updatePolicy).toHaveBeenCalledWith(
      'demo-project-001',
      expect.objectContaining({ disableDefaultRecipients: true }),
    );
  });

  it('says when the default recipients are kept although FinOps disabled them', () => {
    renderDrawer(
      fakeApi(),
      project({ ...stored, disableDefaultRecipients: true }),
      jest.fn(),
      admin,
    );
    expect(screen.getByText(/still receive/i)).toBeInTheDocument();
  });

  /** The drawer as the page shows it: the project is read again after a save. */
  function reloadable(s: SpendSettings, before: object, after: object) {
    const api = fakeApi();
    const page: { show?: (p: ProjectSpend) => void } = {};
    const ui = (p: ProjectSpend) => (
      <TestApiProvider apis={[[gcpSpendApiRef, api]]}>
        <PolicyDrawer
          project={p}
          settings={s}
          onClose={jest.fn()}
          onSaved={async () => page.show!(project(after))}
        />
      </TestApiProvider>
    );
    const view = render(ui(project(before)));
    page.show = p => view.rerender(ui(p));
    return api;
  }

  // Removing the last contact makes the backend bring the default recipients back.
  it('never sends a switch nobody touched, also after the stored value changed', async () => {
    const contact = { email: 'ana@example.com', state: 'ACTIVE' as const };
    const api = reloadable(
      owner,
      {
        ...stored,
        alertContacts: [contact],
        disableDefaultRecipients: true,
        defaultRecipientsDisabled: true,
      },
      stored,
    );
    await userEvent.clear(screen.getByLabelText(/alert contacts/i));
    await save();
    await save();
    expect(api.updatePolicy).toHaveBeenCalledTimes(2);
    expect(api.updatePolicy.mock.calls[1][1]).not.toHaveProperty(
      'disableDefaultRecipients',
    );
  });

  it('sends nothing again that was saved, and shows what is stored', async () => {
    const api = reloadable(admin, stored, {
      ...stored,
      alertContacts: [{ email: 'ana@example.com', state: null }],
      alertChannels: [{ name: TEAM, state: null }],
    });
    await userEvent.type(
      screen.getByLabelText(/alert contacts/i),
      'Ana@Example.com',
    );
    await userEvent.type(channels(), ` ${TEAM} `);
    await userEvent.click(off()!);
    await save();
    expect(screen.getByLabelText(/alert contacts/i)).toHaveValue(
      'ana@example.com',
    );
    expect(channels()).toHaveValue(TEAM);
    expect(off()).not.toBeChecked();
    await save();
    const [, change] = api.updatePolicy.mock.calls[1];
    expect(change).not.toHaveProperty('alertContacts');
    expect(change).not.toHaveProperty('alertChannels');
    expect(change).not.toHaveProperty('disableDefaultRecipients');
    // Several saves and typed fields: above the default 5 s on a loaded machine.
  }, 20_000);

  it('marks the field of the refused channel, not the contacts', async () => {
    const api = fakeApi({
      updatePolicy: jest.fn(async () => {
        throw new GcpSpendApiError(
          400,
          'INVALID_REQUEST',
          'alertChannels: no',
          {
            field: 'alertChannels',
          },
        );
      }),
    });
    renderDrawer(api, project(stored), jest.fn(), admin);
    await userEvent.type(channels(), TEAM);
    await save();
    expect(channels()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText(/alert contacts/i)).not.toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });

  it('says which channels receive nothing', () => {
    renderDrawer(
      fakeApi(),
      project({ ...stored, alertChannels: [{ name: TEAM, state: 'MISSING' }] }),
      jest.fn(),
      admin,
    );
    expect(screen.getByText(/team receives nothing/i)).toBeInTheDocument();
  });

  it.each(['alertChannels', 'disableDefaultRecipients'])(
    'shows the refusal of %s next to the recipients',
    async field => {
      const api = fakeApi({
        updatePolicy: jest.fn(async () => {
          throw new GcpSpendApiError(
            400,
            'INVALID_REQUEST',
            `${field}: refused for this reason`,
            { field },
          );
        }),
      });
      renderDrawer(api, project(stored), jest.fn(), admin);
      await userEvent.type(channels(), TEAM);
      await save();
      expect(screen.getByText('refused for this reason')).toBeInTheDocument();
    },
  );
});

describe('PolicyDrawer before a hard cap that would not be applied', () => {
  it.each([
    ['environment_unknown', /gives the project no environment/i],
    ['environment_changed', /gives the project another environment/i],
  ] as const)('warns before the save: %s', (hardCapBlocker, text) => {
    renderDrawer(fakeApi(), project({ hardCapBlocker }));
    choose('Cap mode', /hard/i);
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});

describe('PolicyDrawer and the caps at Google (#25)', () => {
  it('says a cap is still armed, whatever the cap mode shown', () => {
    renderDrawer(fakeApi(), project({ armedAtGoogle: ['Gemini API'] }));
    expect(
      screen.getByText(/still armed at Google for Gemini API/),
    ).toBeInTheDocument();
  });

  it('shows both amounts and puts them back on demand', async () => {
    const api = fakeApi();
    const onSaved = jest.fn();
    renderDrawer(
      api,
      project({
        changedInGoogle: [
          { service: 'Gemini API', amount: 600, googleAmount: 50 },
          { service: 'Cloud Run', amount: 600, googleAmount: null },
        ],
      }),
      onSaved,
    );
    expect(
      screen.getByText(/Gemini API: .*600.* here, .*50.* in Google/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Cloud Run: .* here, no cap/)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: /restore the google spend caps/i }),
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.restoreCapAmount).toHaveBeenCalledWith('demo-project-001');
  });

  it('says when an immediate pause cannot be checked', () => {
    renderDrawer(fakeApi(), project({ grossUnchecked: true }), jest.fn(), {
      ...settings,
      enforcementProvider: 'gcp-native-spend-cap',
    });
    choose('Cap mode', /hard/i);
    expect(screen.getByText(/cannot be checked/)).toBeInTheDocument();
  });

  it('warns that Google would pause a service at once', () => {
    renderDrawer(
      fakeApi(),
      project({
        monthlySpend: 0,
        serviceGross: [{ service: 'Gemini API', gross: 1e9 }],
      } as Partial<ProjectSpend>),
      jest.fn(),
      { ...settings, enforcementProvider: 'gcp-native-spend-cap' },
    );
    choose('Cap mode', /hard/i);
    expect(
      screen.getByText(/Google will pause at once: Gemini API/),
    ).toBeInTheDocument();
  });
});

describe('PolicyDrawer and a workload stop (#24)', () => {
  const stop = {
    ...settings,
    enforcementProvider: 'reversible-workload-stop',
  };

  it('shows what a lift asks of a person', () => {
    renderDrawer(
      fakeApi(),
      project({
        cap: { status: 'lift_unconfirmed', note: 'web stay off: start them.' },
      }),
    );
    expect(screen.getByText('web stay off: start them.')).toBeInTheDocument();
  });

  it('says before the cap what would stay up, by reason', async () => {
    const api = fakeApi();
    jest.mocked(api.capPreview).mockResolvedValue({
      preview: {
        wouldStop: 1,
        wouldStayUp: [
          { reason: 'temporary public address', count: 3 },
          { reason: 'Local SSD', count: 1 },
        ],
        partial: true,
      },
    });
    renderDrawer(api, project(), jest.fn(), stop);
    choose('Cap mode', /hard/i);
    expect(
      await screen.findByText(
        /1 resource\(s\) would be stopped\. Would stay up: 3 with temporary public address, 1 with Local SSD\. Not everything/,
      ),
    ).toBeInTheDocument();
  });

  it('says when it could not be checked', async () => {
    const api = fakeApi();
    jest.mocked(api.capPreview).mockRejectedValue(new Error('no'));
    renderDrawer(api, project(), jest.fn(), stop);
    choose('Cap mode', /hard/i);
    expect(await screen.findByText(/could not be checked/)).toBeInTheDocument();
  });
});

describe('PolicyDrawer in gitops mode (#99)', () => {
  const gitops: SpendSettings = {
    ...settings,
    mutationMode: 'gitops',
    canManage: true,
    alertContacts: { enabled: true, allowedDomains: ['example.com'], max: 5 },
  };
  const withContacts = project({ alertContacts: [], alertChannels: [] });

  it('warns that the addresses are written to Git, and offers no channel nor default recipients', () => {
    renderDrawer(fakeApi(), withContacts, jest.fn(), gitops);
    expect(screen.getByText(/written to the Git repository/i)).toBeVisible();
    expect(screen.getByLabelText(/alert contacts/i)).toBeInTheDocument();
    expect(
      screen.queryByLabelText(/existing notification channel/i),
    ).toBeNull();
    expect(screen.queryByLabelText(/stop e-mailing/i)).toBeNull();
  });

  it('says nothing of Git in api mode', () => {
    renderDrawer(fakeApi(), withContacts, jest.fn(), {
      ...gitops,
      mutationMode: 'api',
    });
    expect(screen.queryByText(/written to the Git repository/i)).toBeNull();
    expect(
      screen.getByLabelText(/existing notification channel/i),
    ).toBeInTheDocument();
  });

  it('says that saving here replaces the addresses kept from api mode', () => {
    renderDrawer(
      fakeApi(),
      project({ alertContacts: [], apiModeContacts: 2 }),
      jest.fn(),
      gitops,
    );
    expect(
      screen.getByText(/replaces the 2 addresses kept from api mode/i),
    ).toBeVisible();
  });
});

describe('PolicyDrawer: Google holds another amount (question 10)', () => {
  const differing = project({
    budgetDifference: { google: '900 EUR', backstage: 500, currency: 'EUR' },
  });

  it('shows both amounts and which one the plugin uses, and puts Backstage back on one action', async () => {
    const api = fakeApi();
    renderDrawer(api, differing);
    expect(screen.getByText(/900 EUR/)).toHaveTextContent(/500\.00/);
    expect(screen.getByText(/900 EUR/)).toHaveTextContent(
      /alerts and hard cap use/i,
    );
    expect(screen.getByText(/900 EUR/)).toHaveTextContent(
      /alerts raised from Google's Pub\/Sub notifications follow Google's/i,
    );
    await userEvent.click(screen.getByRole('button', { name: /put .* back/i }));
    expect(api.restoreBudgetAmount).toHaveBeenCalledWith('demo-project-001');
    expect(await screen.findByRole('status')).toHaveTextContent(
      /next budget sync/i,
    );
  });

  it('shows nothing of it otherwise', () => {
    renderDrawer(fakeApi(), project());
    expect(screen.queryByRole('button', { name: /put .* back/i })).toBeNull();
  });

  it.each([
    [
      'merge',
      /A hard cap takes effect when the change request is merged\. A lift is immediate\./,
    ],
    ['save', /A hard cap applies as soon as it is saved\./],
  ] as const)(
    'says when a hard cap applies (%s)',
    async (capAppliesOn, text) => {
      renderDrawer(
        fakeApi(),
        project({
          policy: { ...project().policy!, capMode: 'HARD' },
          hardCapMarginPct: 20,
        }),
        jest.fn(),
        { ...settings, capAppliesOn },
      );
      expect(await screen.findByText(text)).toBeInTheDocument();
    },
  );

  it('says what a saved cap waits for, with the link', async () => {
    renderDrawer(
      fakeApi(),
      project({
        capChange: {
          state: 'waiting',
          changeRequestUrl: 'https://example.com/mr/1',
          inForce: { capMode: 'SOFT', capAmount: null },
        },
      }),
    );
    expect(
      await screen.findByText(/Waits for the merge of the change request/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Open the change request' }),
    ).toHaveAttribute('href', 'https://example.com/mr/1');
  });

  const lift =
    /To stop it at once, lift the cap.*FinOps.*once the project is capped.*Lift the cap/;

  it.each([
    ['saved hard and enforced', { hardCap: { enforced: true } }],
    [
      'held while a soft cap waits',
      {
        capChange: {
          state: 'waiting' as const,
          inForce: { capMode: 'HARD' as const, capAmount: 120 },
        },
      },
    ],
    [
      'applied',
      {
        cap: {
          status: 'enforced' as const,
        },
      },
    ],
  ])(
    'says how to stop a cap at once, and who can, when Soft is chosen (%s)',
    async (_n, state) => {
      renderDrawer(fakeApi(), project(state as Partial<ProjectSpend>));
      expect(await screen.findByText(lift)).toBeInTheDocument();
    },
  );

  it('says nothing of lifting when no cap is in force', async () => {
    renderDrawer(fakeApi(), project());
    await screen.findByRole('button', { name: /Cap mode/ });
    expect(screen.queryByText(lift)).not.toBeInTheDocument();
  });

  it('says the amount it read under the field (#158)', async () => {
    renderDrawer(fakeApi());
    const field = screen.getByLabelText(/monthly threshold/i);
    await userEvent.clear(field);
    await userEvent.type(field, '150');
    expect(field).toHaveAccessibleDescription(/Read as €150\.00 a month\./);
    await userEvent.type(field, ',5');
    expect(field).not.toHaveAccessibleDescription(/Read as/);
  });
});
