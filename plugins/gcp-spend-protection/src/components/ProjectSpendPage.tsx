/**
 * Self-service page `/gcp-spend` (issue #13, spec §5.1): the caller's projects with their month-to-date spend, the
 * threshold (marked when it is the environment default), a % bar, the pacing indicator, the cap badge, a 30-day
 * sparkline and the top 3 services; filters by environment, pacing and alert level; the budget sync state; the
 * caller's exception requests (issue #17). A 403 is explained; any other failure shows the error and a retry, never
 * stale rows (an empty or old list would be presented as the truth).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApi } from '@backstage/frontend-plugin-api';
import {
  Alert,
  Box,
  Button,
  Cell,
  Column,
  Flex,
  Link,
  Row,
  Select,
  TableBody,
  TableHeader,
  TableRoot,
  Text,
} from '@backstage/ui';
import {
  EmptyState,
  ShadowModeBadge,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { gcpSpendApiRef, GcpSpendApiError } from '../api/GcpSpendClient';
import type { MyRequest, ProjectSpend, SpendSettings } from '../api/types';
import { ApprovalQueue } from './ApprovalQueue';
import { PolicyDrawer } from './PolicyDrawer';
import { Sparkline } from './Sparkline';
import {
  capBadge,
  capChangeText,
  capState,
  filterProjects,
  formatMoney,
  percentOfThreshold,
  ProjectFilters,
  safeHref,
  splitLinks,
  statusLabel,
} from './view';

type Loaded = {
  settings: SpendSettings;
  projects: ProjectSpend[];
  requests: MyRequest[];
};
type State =
  | { kind: 'loading' }
  | { kind: 'forbidden'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: Loaded };

const PACING = ['ON_TRACK', 'AHEAD', 'WARNING', 'CRITICAL'];
const ALERTS = ['CRITICAL', 'WARNING', 'INFO', 'NONE'];
/** Key of the "All" option: no environment, pacing or alert level is spelled so. */
const ALL = '_all';
/** Content-sized columns: a table wider than the screen scrolls instead of cutting its cells. */
const AUTO_TABLE = { tableLayout: 'auto' } as const;
const NOWRAP = { whiteSpace: 'nowrap' } as const;
const WRAPPED = {
  overflowWrap: 'anywhere',
  minWidth: '10rem',
  maxWidth: '18rem',
} as const;

const PROJECT_COLUMNS = [
  'Project',
  'Month to date',
  'Threshold',
  'Used',
  'Pacing',
  'Cap',
  'Last 30 days',
  'Top services',
  'Budget',
];

const ragOf = (indicator: string | undefined) => {
  if (indicator === 'CRITICAL') return 'red' as const;
  if (indicator === 'WARNING' || indicator === 'AHEAD') return 'amber' as const;
  if (indicator === 'ON_TRACK') return 'green' as const;
  return 'grey' as const;
};

export function ProjectSpendPage() {
  const api = useApi(gcpSpendApiRef);
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [filters, setFilters] = useState<ProjectFilters>({});
  const [editing, setEditing] = useState<string>();
  const [loads, setLoads] = useState(0);

  /** `quiet`: keep the current rows on screen while reloading (after a save); a failure still replaces them. */
  // Only the latest load may set the state: an older one answering last would show stale rows.
  const latest = useRef(0);
  const load = useCallback(
    async (quiet = false) => {
      const seq = ++latest.current;
      if (!quiet) {
        setState({ kind: 'loading' });
        setLoads(n => n + 1);
      }
      try {
        const [settings, list, requests] = await Promise.all([
          api.getSettings(),
          api.listProjects(),
          api.listMyRequests(),
        ]);
        if (seq !== latest.current) return;
        setState({
          kind: 'ready',
          data: { settings, projects: list.projects, requests },
        });
      } catch (e) {
        if (seq !== latest.current) return;
        if (e instanceof GcpSpendApiError && e.status === 403) {
          setState({ kind: 'forbidden', message: e.message });
        } else {
          setState({
            kind: 'error',
            message:
              e instanceof GcpSpendApiError
                ? `${e.code}: ${e.message}`
                : 'The spend data could not be loaded.',
          });
        }
      }
    },
    [api],
  );

  useEffect(() => {
    load();
  }, [load]);

  const data = state.kind === 'ready' ? state.data : undefined;
  const environments = useMemo(
    () =>
      data
        ? [
            ...new Set(
              data.projects
                .map(p => p.environment)
                .filter((e): e is string => !!e),
            ),
          ].sort()
        : [],
    [data],
  );

  if (state.kind === 'loading') {
    return (
      <Text as="p" aria-busy="true">
        Loading spend data…
      </Text>
    );
  }
  if (state.kind === 'forbidden') {
    return (
      <EmptyState
        title="You are not allowed to see project spend"
        description={`Ask your Backstage administrator for the permission (${state.message}).`}
      />
    );
  }
  if (state.kind === 'error') {
    return (
      <Box p="3">
        <Alert
          role="alert"
          status="danger"
          icon
          title={`Spend data is unavailable right now. ${state.message}`}
          customActions={
            <Button variant="secondary" onPress={() => load()}>
              Retry
            </Button>
          }
        />
      </Box>
    );
  }

  const { settings, projects, requests } = state.data;
  const shown = filterProjects(projects, filters);
  const editingProject = projects.find(p => p.projectId === editing);
  const select = (
    label: string,
    key: keyof ProjectFilters,
    options: string[],
  ) => (
    <Select
      label={label}
      options={[
        { value: ALL, label: 'All' },
        ...options.map(o => ({
          value: o,
          // An environment is a configuration key, not a status.
          label: key === 'environment' ? o : statusLabel(o),
        })),
      ]}
      value={filters[key] ?? ALL}
      onChange={v =>
        setFilters({ ...filters, [key]: v === ALL ? undefined : String(v) })
      }
      style={{ flex: '1 1 10rem', maxWidth: '16rem' }}
    />
  );

  return (
    <Box p={{ initial: '3', sm: '6' }}>
      <Flex direction="column" gap="4">
        <Flex gap="3" align="center" style={{ flexWrap: 'wrap' }}>
          <Text as="h1" variant="title-medium" weight="bold">
            Project spend
          </Text>
          <ShadowModeBadge shadowMode={settings.shadowMode} />
          <Button variant="secondary" onPress={() => load()}>
            Refresh
          </Button>
        </Flex>
        <Text as="p" variant="body-small">
          Months and days are counted in US Pacific time, as Google bills them.
        </Text>
        {!!settings.budgetProblems?.length && (
          <Alert
            role="alert"
            status="danger"
            icon
            title={`No budget is written until the configuration is corrected: ${settings.budgetProblems.join(
              '; ',
            )}`}
          />
        )}
        {!!settings.budgetsToAdopt?.length && (
          <>
            <Alert
              status="warning"
              icon
              title="These recorded budgets are not written, and no second budget is made, until the configuration says which: budgets.allowSecond for a second budget of the plugin, or add to gcpSpendProtection.budgets.adopt:"
            />
            <Box as="pre" m="0" aria-label="budgets.adopt lines">
              {settings.budgetsToAdopt
                .map(e => `- projectId: ${e.projectId}\n  budget: ${e.budget}`)
                .join('\n')}
            </Box>
          </>
        )}
        {!!settings.budgetUnmatched?.length && (
          <Alert
            status="warning"
            icon
            title={`Entries of the budgets configuration that match no project with a saved threshold: ${settings.budgetUnmatched.join(
              ', ',
            )}`}
          />
        )}
        {settings.canManage && (
          <ApprovalQueue
            // Read again with the page.
            key={loads}
            shadowMode={settings.shadowMode}
            onDecided={() => load(true)}
          />
        )}
        {projects.length === 0 ? (
          <EmptyState
            title="No project to show"
            description="You have no Google Cloud project with spend data yet, or the billing export has not been read."
          />
        ) : (
          <>
            <Flex gap="3" style={{ flexWrap: 'wrap' }}>
              {select('Environment', 'environment', environments)}
              {select('Pacing', 'pacing', PACING)}
              {select('Alert level', 'alertLevel', ALERTS)}
            </Flex>
            <Box style={{ overflowX: 'auto' }}>
              <TableRoot aria-label="Project spend" style={AUTO_TABLE}>
                <TableHeader>
                  {PROJECT_COLUMNS.map((h, i) => (
                    <Column key={h} id={h} isRowHeader={i === 0}>
                      {h}
                    </Column>
                  ))}
                </TableHeader>
                <TableBody>
                  {shown.map(p => (
                    <ProjectRow
                      key={p.projectId}
                      project={p}
                      settings={settings}
                      onConfigure={() => setEditing(p.projectId)}
                    />
                  ))}
                </TableBody>
              </TableRoot>
            </Box>
          </>
        )}
        <MyRequests
          requests={requests}
          currencyOf={id =>
            projects.find(p => p.projectId === id)?.policy?.currency ??
            settings.currency
          }
        />
      </Flex>
      {editingProject && (
        <PolicyDrawer
          project={editingProject}
          settings={settings}
          onClose={() => setEditing(undefined)}
          onSaved={() => load(true)}
        />
      )}
    </Box>
  );
}

function Note(props: { children: React.ReactNode }) {
  return (
    <Text as="div" variant="body-small">
      {props.children}
    </Text>
  );
}

function ProjectRow(props: {
  project: ProjectSpend;
  settings: SpendSettings;
  onConfigure: () => void;
}) {
  const { project: p, settings } = props;
  const currency = p.policy?.currency ?? settings.currency;
  const pct = percentOfThreshold(p);
  const sync = p.budgetSync;
  return (
    <Row id={p.projectId} textValue={p.displayName}>
      <Cell>
        <Box style={{ minWidth: '10rem' }}>
          <Text as="div" weight="bold">
            {p.displayName}
          </Text>
          <Note>
            {p.projectId}
            {p.environment ? ` · ${p.environment}` : ''}
          </Note>
          {/* Here, not in a last column: the table is wider than a screen beside a side navigation. */}
          {p.accessLevel !== 'read' && (
            <Box mt="2">
              <Button
                variant="secondary"
                onPress={props.onConfigure}
                aria-label={`Configure ${p.displayName}`}
              >
                Configure
              </Button>
            </Box>
          )}
        </Box>
      </Cell>
      <Cell>
        <Text style={NOWRAP}>
          {formatMoney(p.monthToDateNetCost, currency)}
        </Text>
      </Cell>
      <Cell>
        <Text style={NOWRAP}>
          {p.effectiveThreshold === null
            ? '—'
            : formatMoney(p.effectiveThreshold, currency)}
        </Text>
        {p.thresholdIsDefault && <Note>environment default</Note>}
      </Cell>
      <Cell>
        {pct === null ? (
          <Text>—</Text>
        ) : (
          // The library has no progress bar.
          <div
            role="progressbar"
            aria-label={`${Math.round(pct)}% of the threshold`}
            aria-valuenow={Math.round(pct)}
            aria-valuemin={0}
            aria-valuemax={100}
            style={{
              width: 80,
              height: 8,
              borderRadius: 'var(--bui-radius-full)',
              background: 'var(--bui-bg-neutral-2)',
              border: '1px solid var(--bui-border-2)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${Math.min(pct, 100)}%`,
                height: '100%',
                background:
                  pct >= 100
                    ? 'var(--bui-negative-fg-subdued)'
                    : 'var(--bui-warning-fg-subdued)',
              }}
            />
          </div>
        )}
      </Cell>
      <Cell>
        {p.pacing ? (
          <StatusChip
            status={ragOf(p.pacing.indicator)}
            label={statusLabel(p.pacing.indicator)}
          />
        ) : (
          <Text>—</Text>
        )}
        {p.alertLevel && (
          <Text as="div" variant="body-small">
            {p.openAlerts} open alert{p.openAlerts === 1 ? '' : 's'} (
            {statusLabel(p.alertLevel)})
          </Text>
        )}
      </Cell>
      <Cell>
        <Text style={NOWRAP}>{capBadge(p, settings.shadowMode)}</Text>
        {p.capChange && (
          <Text as="div" variant="body-small">
            {capChangeText(p, currency)}
          </Text>
        )}
        {capState(p) && (
          <Text as="div" variant="body-small">
            {capState(p)}
          </Text>
        )}
      </Cell>
      <Cell>
        <Sparkline points={p.dailySpend} label={p.displayName} />
      </Cell>
      <Cell>
        <Box as="ol" m="0" pl="4">
          {p.topServices.map(s => (
            <li key={s.serviceId}>
              <Text style={NOWRAP}>
                {s.description ?? s.serviceId}:{' '}
                {formatMoney(s.netCost, currency)}
              </Text>
            </li>
          ))}
        </Box>
      </Cell>
      <Cell>
        <Box style={sync?.lastError || p.pendingRequest ? WRAPPED : undefined}>
          {sync &&
            (safeHref(sync.changeRequestUrl) ? (
              <Link
                href={safeHref(sync.changeRequestUrl)}
                target="_blank"
                rel="noreferrer"
              >
                {statusLabel(sync.status)}
              </Link>
            ) : (
              <Text>{statusLabel(sync.status)}</Text>
            ))}
          {p.budgetDifference && (
            <Text as="div" variant="body-small">
              Google holds {p.budgetDifference.google}, changed outside
              Backstage
            </Text>
          )}
          {(p.disableDefaultRecipients || p.defaultRecipientsDisabled) && (
            <Text as="div" variant="body-small">
              default recipients off
            </Text>
          )}
          {sync?.lastError && (
            <Text as="div" variant="body-small">
              {splitLinks(sync.lastError).map((part, i) =>
                part.href ? (
                  <Link
                    key={i}
                    href={part.href}
                    target="_blank"
                    rel="noreferrer"
                    variant="body-small"
                  >
                    {part.text}
                  </Link>
                ) : (
                  part.text
                ),
              )}
            </Text>
          )}
          {p.pendingRequest && (
            <Text as="div" variant="body-small">
              Exception request pending (
              {formatMoney(p.pendingRequest.requestedThreshold, currency)})
            </Text>
          )}
        </Box>
      </Cell>
    </Row>
  );
}

function MyRequests(props: {
  requests: MyRequest[];
  currencyOf: (projectId: string) => string | null;
}) {
  return (
    <Box as="section" aria-label="My requests" mt="4">
      <Flex direction="column" gap="2">
        <Text as="h2" variant="title-small" weight="bold">
          My requests
        </Text>
        {props.requests.length === 0 ? (
          <Text as="p">You have no exception request.</Text>
        ) : (
          <Box style={{ overflowX: 'auto' }}>
            <TableRoot aria-label="My requests" style={AUTO_TABLE}>
              <TableHeader>
                {['Project', 'Requested', 'Status', 'Decision'].map((h, i) => (
                  <Column key={h} id={h} isRowHeader={i === 0}>
                    {h}
                  </Column>
                ))}
              </TableHeader>
              <TableBody>
                {props.requests.map(r => (
                  <Row key={r.id} id={r.id} textValue={r.projectId}>
                    <Cell>
                      <Text>{r.projectId}</Text>
                    </Cell>
                    <Cell>
                      <Text style={NOWRAP}>
                        {formatMoney(
                          r.requestedThreshold,
                          props.currencyOf(r.projectId),
                        )}{' '}
                        ({statusLabel(r.requestedCapMode)})
                      </Text>
                    </Cell>
                    <Cell>
                      <Text>{statusLabel(r.status)}</Text>
                    </Cell>
                    <Cell>
                      <Box style={{ overflowWrap: 'anywhere' }}>
                        <Text>{r.decisionReason ?? ''}</Text>
                      </Box>
                    </Cell>
                  </Row>
                ))}
              </TableBody>
            </TableRoot>
          </Box>
        )}
      </Flex>
    </Box>
  );
}
