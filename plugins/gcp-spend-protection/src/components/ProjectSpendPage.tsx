/**
 * Self-service page `/gcp-spend` (issue #13, spec §5.1): the caller's projects with their month-to-date spend, the
 * threshold (marked when it is the environment default), a % bar, the pacing indicator, the cap badge, a 30-day
 * sparkline and the top 3 services; filters by environment, pacing and alert level; the budget sync state; the
 * caller's exception requests (issue #17). A 403 is explained; a first read that fails shows the error and a retry. A
 * later one keeps what was read, with what was open and typed, and says that it was read earlier (#164).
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
import { LiftCap } from './LiftCap';
import { RetryAlert } from './RetryAlert';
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

/**
 * While an answer or the end of a lift is awaited: often for five minutes, then seldom, since a machine that cannot be
 * started is waited for during days.
 */
const WATCH_EVERY_MS = 15_000;
const WATCH_OFTEN_READS = 20;
const WATCH_SELDOM_MS = 300_000;
/** From this many cards on, each is folded and the list of them scrolls: the projects stay within reach. */
const FOLD_FROM = 4;

const liftCardId = (projectId: string) => `gcp-spend-lift-${projectId}`;

/** From the row to the card at the top: its reason field, or its name for who may not lift. */
function goToLift(projectId: string) {
  const card = document.getElementById(liftCardId(projectId));
  const target =
    card?.querySelector<HTMLElement>('textarea') ??
    card?.querySelector<HTMLElement>('h3');
  target?.focus();
  // The top of the card, so that the name of the project stays above the field.
  card?.scrollIntoView?.({ block: 'start' });
}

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

  /** A later read failed: what is on screen stays, and is said to be old. */
  const [stale, setStale] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // The projects whose lift waits for an answer, and a count of the reads made for them.
  const [watched, setWatched] = useState<ReadonlySet<string>>(new Set());
  const [reads, setReads] = useState(0);
  const [visible, setVisible] = useState(
    () => document.visibilityState !== 'hidden',
  );
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [goTo, setGoTo] = useState<{ projectId: string }>();
  // Seen stopped since the page opened: the end of its lift is told here, not only to whoever asked.
  const stopped = useRef(new Set<string>());

  /**
   * `quiet`: keep what is on screen while reading, and leave it, marked as old, if the read fails. `retry`: as after a
   * first read that failed, without taking its error away before an answer. Resolves to what was read, if it was.
   */
  // Only the latest load may set the state: an older one answering last would show stale rows.
  const latest = useRef(0);
  const load = useCallback(
    async (mode: 'first' | 'quiet' | 'retry' = 'first') => {
      const seq = ++latest.current;
      if (mode !== 'quiet') setLoads(n => n + 1);
      if (mode === 'first') setState({ kind: 'loading' });
      try {
        const [settings, list, requests] = await Promise.all([
          api.getSettings(),
          api.listProjects(),
          api.listMyRequests(),
        ]);
        const data = { settings, projects: list.projects, requests };
        if (seq !== latest.current) return data;
        setRetrying(false);
        setStale(false);
        setState({ kind: 'ready', data });
        return data;
      } catch (e) {
        if (seq !== latest.current) return undefined;
        setRetrying(false);
        if (e instanceof GcpSpendApiError && e.status === 403) {
          setState({ kind: 'forbidden', message: e.message });
        } else if (mode === 'quiet') {
          setStale(true);
        } else {
          setState({
            kind: 'error',
            message:
              e instanceof GcpSpendApiError
                ? `${e.code}: ${e.message}`
                : 'The spend data could not be loaded.',
          });
        }
        return undefined;
      }
    },
    [api],
  );
  const retry = (mode: 'quiet' | 'retry') => {
    setRetrying(true);
    load(mode);
  };

  useEffect(() => {
    load();
  }, [load]);

  const follow = useCallback(async () => {
    await load('quiet');
  }, [load]);
  const watching =
    watched.size > 0 ||
    (state.kind === 'ready' &&
      state.data.projects.some(
        p => p.lift && p.cap?.status === 'lift_unconfirmed',
      ));
  // Nothing is read for a tab nobody looks at; it reads at once when it is looked at again.
  const watchingNow = useRef(watching);
  watchingNow.current = watching;
  useEffect(() => {
    const seen = () => {
      const now = document.visibilityState !== 'hidden';
      setVisible(now);
      if (now && watchingNow.current) {
        setReads(0);
        follow();
      }
    };
    document.addEventListener('visibilitychange', seen);
    return () => document.removeEventListener('visibilitychange', seen);
  }, [follow]);

  useEffect(() => {
    if (!watching || !visible) return undefined;
    // One read at a time: the next is set once this one has ended.
    const timer = setTimeout(
      () => follow().finally(() => setReads(n => n + 1)),
      reads < WATCH_OFTEN_READS ? WATCH_EVERY_MS : WATCH_SELDOM_MS,
    );
    return () => clearTimeout(timer);
  }, [watching, visible, reads, follow]);

  // After the render that opened the card.
  useEffect(() => {
    if (goTo) goToLift(goTo.projectId);
  }, [goTo]);

  const watch = useCallback((projectId: string, on: boolean) => {
    // Someone just asked: often again.
    if (on) setReads(0);
    setWatched(before => {
      if (before.has(projectId) === on) return before;
      const next = new Set(before);
      if (on) next.add(projectId);
      else next.delete(projectId);
      return next;
    });
  }, []);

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
        <RetryAlert
          title={`Spend data is unavailable right now. ${state.message}`}
          retrying={retrying}
          onRetry={() => retry('retry')}
        />
      </Box>
    );
  }

  const { settings, projects, requests } = state.data;
  const shown = filterProjects(projects, filters);
  for (const p of projects) if (p.lift) stopped.current.add(p.projectId);
  const liftCards = projects.filter(p => stopped.current.has(p.projectId));
  const folded = liftCards.length >= FOLD_FROM;
  const toggle = (projectId: string, open: boolean) =>
    setOpened(before => {
      const next = new Set(before);
      if (open) next.add(projectId);
      else next.delete(projectId);
      return next;
    });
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
          <Button
            variant="secondary"
            onPress={() => {
              setReads(0);
              setLoads(n => n + 1);
              load('quiet');
            }}
          >
            Refresh
          </Button>
        </Flex>
        {stale && (
          <RetryAlert
            status="warning"
            title="The state could not be read again: what is shown below was read earlier and may be old."
            retrying={retrying}
            onRetry={() => retry('quiet')}
          />
        )}
        {!!liftCards.length && (
          <section aria-labelledby="gcp-spend-stopped">
            <Flex direction="column" gap="3">
              <Text
                as="h2"
                id="gcp-spend-stopped"
                variant="title-small"
                weight="bold"
              >
                Hard caps
              </Text>
              <Box
                as="ul"
                m="0"
                p="0"
                style={{
                  listStyle: 'none',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 'var(--bui-space-3)',
                  maxWidth: '48rem',
                  ...(folded ? { maxHeight: '60vh', overflowY: 'auto' } : {}),
                }}
              >
                {liftCards.map(p => {
                  const open = !folded || opened.has(p.projectId);
                  return (
                    <Box
                      as="li"
                      key={p.projectId}
                      id={liftCardId(p.projectId)}
                      p={folded ? '2' : '3'}
                      style={{
                        border: '1px solid var(--bui-border-2)',
                        borderRadius: 'var(--bui-radius-3)',
                        flexShrink: 0,
                      }}
                    >
                      <Flex direction="column" gap="2">
                        <Flex
                          gap="2"
                          align="center"
                          style={{ flexWrap: 'wrap' }}
                        >
                          <Text as="h3" weight="bold" tabIndex={-1}>
                            {p.displayName}
                          </Text>
                          {folded && (
                            <>
                              <Text variant="body-small">{liftState(p)}</Text>
                              <Button
                                variant="secondary"
                                aria-expanded={open}
                                aria-label={`${
                                  open ? 'Hide' : 'Show'
                                } the cap of ${p.displayName}`}
                                onPress={() => toggle(p.projectId, !open)}
                              >
                                {open ? 'Hide' : 'Show'}
                              </Button>
                            </>
                          )}
                        </Flex>
                        {/* Folded, not removed: what was typed or answered stays. */}
                        <div hidden={!open}>
                          <ProjectLift
                            project={p}
                            settings={settings}
                            stale={stale}
                            onRefresh={follow}
                            onWatch={watch}
                          />
                        </div>
                      </Flex>
                    </Box>
                  );
                })}
              </Box>
            </Flex>
          </section>
        )}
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
            // Read again with the page, keeping what it shows.
            read={loads}
            shadowMode={settings.shadowMode}
            onDecided={() => load('quiet')}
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
                      onGoToLift={() => {
                        toggle(p.projectId, true);
                        setGoTo({ projectId: p.projectId });
                      }}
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
          onSaved={async () => {
            // A saved policy changes what the queue says of a request.
            setLoads(n => n + 1);
            await load('quiet');
          }}
          readProject={async () => {
            const read = await load('quiet');
            if (!read) throw new Error('the project could not be read');
            setLoads(n => n + 1);
            return read.projects.find(
              p => p.projectId === editingProject.projectId,
            );
          }}
        />
      )}
    </Box>
  );
}

/** The state of a folded card, in a few words. */
function liftState(p: ProjectSpend): string {
  if (p.lift) return capState(p) ?? 'capped';
  return p.cap?.status === 'lifted' ? 'lifted' : 'no cap holds it';
}

function ProjectLift(props: {
  project: ProjectSpend;
  settings: SpendSettings;
  stale: boolean;
  onRefresh: () => Promise<void>;
  onWatch: (projectId: string, watching: boolean) => void;
}) {
  const { onWatch, project } = props;
  const watch = useCallback(
    (watching: boolean) => onWatch(project.projectId, watching),
    [onWatch, project.projectId],
  );
  return <LiftCap {...props} onWatch={watch} />;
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
  onGoToLift: () => void;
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
          {/* Here, not in a last column: the first is the one a narrow screen shows. */}
          {p.lift && (
            <Box mt="2">
              <Text as="div" weight="bold">
                <span aria-hidden="true">⛔ </span>Stopped by a hard cap
              </Text>
              {!p.lift.allowed && (
                <Note>
                  {p.lift.finopsOnly
                    ? 'Lifting the cap: FinOps only.'
                    : 'Lifting the cap: an owner of the project, or FinOps.'}
                </Note>
              )}
              <Button
                variant="secondary"
                onPress={props.onGoToLift}
                aria-label={`${p.lift.allowed ? 'Lift' : 'See'} the cap of ${
                  p.displayName
                }`}
              >
                {p.lift.allowed ? 'Lift the cap' : 'See the cap'}
              </Button>
            </Box>
          )}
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
