/**
 * Lifting the hard cap of a project from its drawer (#149): who may, why, what happens next and where the lift stands.
 * The backend decides who may (`lift.allowed`) and checks it again.
 */
import { useState } from 'react';
import { useApi } from '@backstage/frontend-plugin-api';
import { Alert, Button, Flex, Text, TextAreaField } from '@backstage/ui';
import { gcpSpendApiRef, GcpSpendApiError } from '../api/GcpSpendClient';
import type { ProjectSpend, SpendSettings } from '../api/types';
import { capState } from './view';

const NEXT: Record<string, string> = {
  'reversible-workload-stop':
    'Lifting starts again what the cap stopped. It is followed until each is read back running; what stays off is named here.',
  'gcp-native-spend-cap': 'Lifting resumes the services Google paused.',
  webhook: 'Lifting tells the receiver to undo the stop.',
};

export function LiftCap(props: {
  project: ProjectSpend;
  settings: SpendSettings;
  onSaved: () => Promise<void> | void;
}) {
  const { project, settings } = props;
  const api = useApi(gcpSpendApiRef);
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  const offer = project.lift;
  if (!offer && !result) return null;
  const underWay = project.cap?.status === 'lift_unconfirmed';

  async function lift(release: boolean) {
    const why = reason.trim();
    if (!why) {
      setMissing(true);
      return;
    }
    setBusy(true);
    setResult(undefined);
    try {
      const done = await api.liftCap(project.projectId, {
        reason: why,
        ...(release ? { release } : {}),
      });
      setResult({
        ok: true,
        text:
          done.cap?.status === 'lift_unconfirmed'
            ? 'Lift under way: it is followed every minute.'
            : 'The cap is lifted.',
      });
      await props.onSaved();
    } catch (e) {
      setResult({
        ok: false,
        text:
          e instanceof GcpSpendApiError
            ? e.message
            : 'The cap could not be lifted.',
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Flex direction="column" gap="2">
      {offer && (
        <>
          <Alert
            status="danger"
            icon
            title={`Hard cap: ${
              underWay
                ? 'Lift under way, not confirmed'
                : capState(project) ?? 'holds this project'
            }`}
          />
          {project.cap?.note && (
            <Alert status="warning" icon title={project.cap.note} />
          )}
          <Text as="p">
            {NEXT[settings.enforcementProvider] ??
              'Lifting asks the provider to undo the cap.'}{' '}
            The cap then does not apply again this billing month unless the
            budget or the margin is raised.
          </Text>
          {offer.allowed ? (
            <>
              <TextAreaField
                label="Why lift it"
                isRequired
                value={reason}
                maxLength={500}
                onChange={v => {
                  setReason(v);
                  setMissing(false);
                }}
                isInvalid={missing}
              />
              {missing && (
                <Alert
                  role="alert"
                  status="danger"
                  icon
                  title="Say why before you lift it."
                />
              )}
              <Flex gap="2" style={{ flexWrap: 'wrap' }}>
                <Button
                  variant="primary"
                  isPending={busy}
                  onPress={() => lift(false)}
                >
                  Lift the cap
                </Button>
                {underWay && settings.canManage && (
                  <Button
                    variant="secondary"
                    isPending={busy}
                    onPress={() => lift(true)}
                  >
                    Release: restored by hand
                  </Button>
                )}
              </Flex>
            </>
          ) : (
            <Text as="p">
              Who can lift it: an owner with configure access to this project,
              or FinOps; only FinOps where the environment keeps hard caps to
              FinOps.
            </Text>
          )}
        </>
      )}
      {result && (
        <Alert
          role={result.ok ? 'status' : 'alert'}
          status={result.ok ? 'success' : 'danger'}
          icon
          title={result.text}
        />
      )}
    </Flex>
  );
}
