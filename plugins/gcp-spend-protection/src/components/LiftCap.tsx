/**
 * The hard cap of one project, at the top of the page (#149): what stopped, who may lift it and why, what happens next,
 * and the lift followed to its end. The words are those of the cap that acted, not of today's configuration.
 * The backend decides who may (`lift.allowed`) and checks it again.
 */
import { useEffect, useRef, useState } from 'react';
import { useApi } from '@backstage/frontend-plugin-api';
import { Alert, Button, Flex, Text, TextAreaField } from '@backstage/ui';
import { gcpSpendApiRef, GcpSpendApiError } from '../api/GcpSpendClient';
import type { ProjectSpend, SpendSettings } from '../api/types';
import { unknownOutcome } from './outcome';

type Cap = NonNullable<ProjectSpend['cap']>;

/** A request still unseen after this long never arrived: the backend records a lift before it calls the provider. */
const LOST_AFTER_MS = 120_000;

/** What the last request of this person got back; the state read since says the rest. */
type Answer = {
  kind: 'lifted' | 'under_way' | 'unconfirmed' | 'unknown' | 'refused';
  release: boolean;
  /** The cap as it was when asked. */
  before: Cap | undefined;
  refusal?: string;
};

/**
 * What a failed request says of the lift. A refusal of the backend is certain. A time-out, a lost connection or an
 * error of a proxy or of the server is not: the lift may have been made.
 */
function kindOf(e: unknown): Answer['kind'] {
  if (e instanceof GcpSpendApiError && e.code === 'UPSTREAM_ERROR') {
    return 'unconfirmed';
  }
  return unknownOutcome(e) ? 'unknown' : 'refused';
}

function whatLiftingDoes(provider: string, cap: Cap | undefined): string {
  switch (provider) {
    case 'reversible-workload-stop':
      return [
        'Lifting starts again what this cap stopped, and nothing else. Each is read back running; what stays off is named here.',
        cap?.keptRunning
          ? `${cap.keptRunning} resource(s) it could not stop kept running.`
          : '',
        cap?.status === 'lift_unconfirmed'
          ? 'What cannot be started is tried for 7 days, then left off: no new cap is applied to this project until it runs again or FinOps releases the cap.'
          : '',
      ]
        .filter(Boolean)
        .join(' ');
    case 'gcp-native-spend-cap':
      return `Lifting resumes ${
        cap?.pausedServices?.join(', ') || 'the services Google paused'
      }; it can take up to one hour.`;
    case 'webhook':
      return "Lifting tells your organization's receiver to undo the stop.";
    default:
      return `Lifting asks the provider ${provider} to undo the cap.`;
  }
}

/** A provider's report, one line each. */
function Lines(props: { text: string }) {
  return (
    <Flex direction="column" gap="1" style={{ overflowWrap: 'anywhere' }}>
      {props.text.split('\n').map((line, i) => (
        <Text as="p" key={i}>
          {line}
        </Text>
      ))}
    </Flex>
  );
}

export function LiftCap(props: {
  project: ProjectSpend;
  settings: SpendSettings;
  /** Reads the projects again, keeping what is on screen. */
  onRefresh: () => Promise<void> | void;
  /** Whether the state has to be read again by itself: an answer is awaited. */
  onWatch: (watching: boolean) => void;
  /** The last read failed: nothing is concluded from what is shown. */
  stale?: boolean;
}) {
  const { project, settings, onWatch } = props;
  const api = useApi(gcpSpendApiRef);
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<Answer>();

  const { cap, lift: offer } = project;
  const held = !!offer;
  const underWay = cap?.status === 'lift_unconfirmed';
  const [late, setLate] = useState<Answer>();
  useEffect(() => {
    if (answer?.kind !== 'unknown') return undefined;
    const timer = setTimeout(() => setLate(answer), LOST_AFTER_MS);
    return () => clearTimeout(timer);
  }, [answer]);
  const lost = !!answer && late === answer && held && !underWay && !props.stale;
  const watching =
    held &&
    !lost &&
    !!answer &&
    !['refused', 'unconfirmed'].includes(answer.kind);
  useEffect(() => onWatch(watching), [watching, onWatch]);
  // Not asked a second time while what the first did is looked for.
  const unanswered = held && answer?.kind === 'unknown';
  // A release is recorded at once or not at all: the next read that succeeds tells which.
  const releasing = unanswered && !!answer?.release;
  const checking = releasing ? !!props.stale : unanswered && !underWay && !lost;

  // The controls that had the focus go away with the cap: the focus goes to what is said instead.
  const root = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  useEffect(() => {
    const at = document.activeElement;
    if (held || !hadFocus.current) return;
    if (at === document.body || root.current?.contains(at)) {
      end.current?.focus();
    }
  }, [held]);

  async function ask(release: boolean) {
    const why = reason.trim();
    if (!why) {
      setTried(true);
      return;
    }
    setBusy(true);
    setAnswer(undefined);
    const before = cap ?? undefined;
    try {
      const done = await api.liftCap(project.projectId, {
        reason: why,
        ...(release ? { release } : {}),
      });
      setAnswer({
        kind: done.cap?.status === 'lift_unconfirmed' ? 'under_way' : 'lifted',
        release,
        before,
      });
    } catch (e) {
      setAnswer({
        kind: kindOf(e),
        release,
        before,
        refusal: e instanceof Error ? e.message : undefined,
      });
    }
    try {
      await props.onRefresh();
    } finally {
      setBusy(false);
    }
  }

  const provider =
    cap?.provider ?? answer?.before?.provider ?? settings.enforcementProvider;
  const armed = [
    ...new Set([
      ...(cap?.armedServices ?? answer?.before?.armedServices ?? []),
      ...(project.armedAtGoogle ?? []),
    ]),
  ];
  const stillArmed = armed.length
    ? `Spend caps are still armed for ${armed.join(
        ', ',
      )}: Google can still pause what reaches its amount.`
    : '';

  let heading = 'not confirmed, it may be in force';
  if (underWay) heading = 'Lift under way, not confirmed';
  else if (cap?.status === 'enforced') heading = 'in force';

  let said: { alert: boolean; text: string } | undefined;
  if (answer?.kind === 'refused') {
    said = { alert: true, text: `Not lifted: ${answer.refusal}` };
  } else if (held && answer?.kind === 'unconfirmed') {
    said = {
      alert: true,
      text: 'The provider did not confirm the lift. The cap may still hold; the plugin asks again.',
    };
  } else if (held && answer) {
    let text = 'The cap is lifted.';
    if (releasing) {
      text = props.stale
        ? 'No answer came: it is not known whether the cap was released. Nothing more is sent until the state is read again.'
        : 'No answer came to the release. Read again: the cap still holds. Releasing again records it only once.';
    } else if (underWay || answer.kind === 'under_way') {
      text = 'Lift under way: it is followed every minute.';
    } else if (lost) {
      text =
        'The cap still reads as in force, with no lift asked: the request may never have arrived. Ask again.';
    } else if (answer.kind === 'unknown') {
      text =
        'Being checked: no answer came, so it is not known whether the lift was made. It is read again by itself; nothing more is sent meanwhile.';
    }
    said = { alert: false, text };
  }

  const lifted = cap?.status === 'lifted' || answer?.kind === 'lifted';
  // Said by the backend to whoever looks, and known at once to whoever asked.
  const released = !!(cap?.released || answer?.release);
  let ending = 'No cap holds this project.';
  if (lifted) {
    ending = released
      ? 'The cap is lifted. Recorded as restored by hand: the provider was not called.'
      : 'The cap is lifted.';
  }
  const resumed = released ? [] : answer?.before?.pausedServices ?? [];

  return (
    <div
      ref={root}
      onFocus={() => {
        hadFocus.current = true;
      }}
      onBlur={e => {
        const to = e.relatedTarget;
        if (to && !e.currentTarget.contains(to)) hadFocus.current = false;
      }}
    >
      <Flex direction="column" gap="2">
        {held ? (
          <>
            <Alert status="danger" icon title={`Hard cap: ${heading}`} />
            {cap?.note && <Lines text={cap.note} />}
            <Text as="p">
              {whatLiftingDoes(provider, cap ?? undefined)} {stillArmed} The
              lifted cap then does not apply again this billing month unless the
              budget or the margin is raised.
            </Text>
          </>
        ) : (
          <>
            <div ref={end} tabIndex={-1}>
              <Alert role="status" status="success" icon title={ending} />
            </div>
            {lifted && cap?.outcome && <Lines text={cap.outcome} />}
            {!!resumed.length && (
              <Text as="p">
                Resuming, within an hour: {resumed.join(', ')}.
              </Text>
            )}
            {stillArmed && <Text as="p">{stillArmed}</Text>}
          </>
        )}
        {said && (
          <Alert
            role={said.alert ? 'alert' : 'status'}
            status={said.alert ? 'danger' : 'info'}
            icon
            title={said.text}
          />
        )}
        {offer && !offer.allowed && (
          <Text as="p">
            {offer.finopsOnly
              ? 'Who can lift it: FinOps only, as the environment keeps hard caps to FinOps or cannot be read.'
              : 'Who can lift it: an owner of this project with configure access, or FinOps.'}
          </Text>
        )}
        {offer?.allowed && (
          <>
            <TextAreaField
              label="Why lift it"
              isRequired
              value={reason}
              maxLength={500}
              onChange={setReason}
              // The library's error colour is under 4.5:1 at this size, in both themes.
              style={{ '--bui-fg-danger': 'var(--bui-fg-primary)' } as object}
              validationBehavior="aria"
              validate={v =>
                tried && !v.trim() ? 'Say why before you lift it.' : true
              }
            />
            <Flex gap="2" style={{ flexWrap: 'wrap' }}>
              <Button
                variant="primary"
                isPending={busy || checking}
                onPress={() => ask(false)}
              >
                {underWay ? 'Ask to lift again' : 'Lift the cap'}
              </Button>
              {underWay && settings.canManage && (
                <Button
                  variant="secondary"
                  isPending={busy || checking}
                  onPress={() => ask(true)}
                >
                  Release: restored by hand
                </Button>
              )}
            </Flex>
            {underWay && settings.canManage && (
              <Text as="p" variant="body-small">
                Release only once the project is restored by hand: it records
                the cap as lifted without calling the provider. A cap raised
                since the lift was asked can apply again at the next run: ask to
                lift again first.
              </Text>
            )}
          </>
        )}
      </Flex>
    </div>
  );
}
