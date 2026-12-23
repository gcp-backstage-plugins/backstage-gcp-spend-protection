/**
 * Configuration drawer of one project (issue #14, spec §4.1–§4.2): threshold, cap mode limited by the environment,
 * hard-cap margin with its impact warning and explicit confirmation, pacing alerts, and a justification above the
 * self-service ceiling, which turns the save into an exception request for FinOps (issue #17). The backend re-checks
 * every guardrail; its refusal (422) is shown next to the field, a pending request (409) is explained.
 */
import { useId, useState } from 'react';
import { useApi } from '@backstage/frontend-plugin-api';
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Flex,
  Select,
  Text,
  TextAreaField,
  TextField,
} from '@backstage/ui';
import { hardCapAmount } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { gcpSpendApiRef, GcpSpendApiError } from '../api/GcpSpendClient';
import type { PolicyChange, ProjectSpend, SpendSettings } from '../api/types';
import { formatMoney, guardrailMessage, hardCapImpact } from './view';

/** What the number controls took: digits, with a decimal point for an amount. `Number()` alone takes `0x10`. */
const AMOUNT = /^\s*(\d+(\.\d*)?|\.\d+)\s*$/;
const WHOLE = /^\s*\d+\s*$/;

type Result = { kind: 'ok' | 'error'; text: string };

export function PolicyDrawer(props: {
  project: ProjectSpend;
  settings: SpendSettings;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { project, settings } = props;
  const api = useApi(gcpSpendApiRef);
  const titleId = useId();
  const env = project.environment
    ? settings.environments[project.environment]
    : undefined;
  const currency = project.policy?.currency ?? settings.currency;
  const money = (v: number) => formatMoney(v, currency);

  const [threshold, setThreshold] = useState(
    String(
      project.policy?.monthlyThreshold ?? project.effectiveThreshold ?? '',
    ),
  );
  const [capMode, setCapMode] = useState<'SOFT' | 'HARD'>(
    project.policy?.capMode ?? 'SOFT',
  );
  const [margin, setMargin] = useState(
    String(project.hardCapMarginPct ?? env?.defaultHardCapMarginPct ?? 0),
  );
  const [confirmed, setConfirmed] = useState(false);
  const [pacing, setPacing] = useState(project.policy?.pacingEnabled ?? true);
  const [justification, setJustification] = useState('');
  const [fieldError, setFieldError] = useState<string>();
  const [result, setResult] = useState<Result>();
  const [busy, setBusy] = useState(false);

  // Same rule as the backend (evaluatePolicyChange): FinOps is the holder of gcp.spend.admin.manage, not a project
  // admin in gcp-core.
  const isFinOps = settings.canManage === true;
  const hardAllowed =
    env?.allowedCapModes === 'soft_or_hard' ||
    (env?.allowedCapModes === 'hard_admin_only' && isFinOps);
  const amount = Number(threshold);
  const notANumber = threshold.trim() !== '' && !AMOUNT.test(threshold);
  const marginPct = Number(margin);
  const aboveCeiling =
    !!env && !isFinOps && amount > env.maxSelfServiceThreshold;
  const hard = capMode === 'HARD';
  const marginNotWhole = margin.trim() !== '' && !WHOLE.test(margin);
  const valid =
    !!env &&
    threshold.trim() !== '' &&
    !notANumber &&
    Number.isFinite(amount) &&
    amount > 0 &&
    (!hard ||
      (confirmed &&
        !marginNotWhole &&
        Number.isInteger(marginPct) &&
        marginPct >= 0)) &&
    (!aboveCeiling || justification.trim() !== '');

  async function save() {
    setBusy(true);
    setFieldError(undefined);
    setResult(undefined);
    const change: PolicyChange = {
      monthlyThreshold: amount,
      capMode,
      ...(hard ? { hardCapMarginPct: marginPct, hardCapConfirmed: true } : {}),
      ...(aboveCeiling ? { justification: justification.trim() } : {}),
      pacingEnabled: pacing,
    };
    try {
      const r = await api.updatePolicy(project.projectId, change);
      setResult(
        r.outcome === 'applied'
          ? {
              kind: 'ok',
              text: settings.shadowMode
                ? 'Saved. Shadow mode: the budget change is recorded, not applied.'
                : 'Saved. The budget is being synced.',
            }
          : {
              kind: 'ok',
              text: `Exception request #${
                r.requestId
              } sent to FinOps (self-service ceiling ${money(r.ceiling)}).`,
            },
      );
      props.onSaved();
    } catch (e) {
      if (e instanceof GcpSpendApiError && e.status === 422) {
        setFieldError(guardrailMessage(String(e.details?.reason ?? e.code)));
      } else if (e instanceof GcpSpendApiError) {
        setResult({ kind: 'error', text: e.message });
      } else {
        setResult({ kind: 'error', text: 'The change could not be saved.' });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      isOpen
      isDismissable={false}
      onOpenChange={open => {
        if (!open) props.onClose();
      }}
      width={420}
      height="100%"
      // A drawer: the library's dialog, held against the right edge.
      style={{
        position: 'fixed',
        top: 0,
        right: 0,
        maxWidth: '100vw',
        maxHeight: '100vh',
        borderRadius: 0,
      }}
    >
      <DialogHeader>Spend policy of {project.displayName}</DialogHeader>
      <DialogBody style={{ overflowWrap: 'anywhere' }}>
        <Flex direction="column" gap="3">
          {!env ? (
            <Text as="p">
              The environment of this project ({project.environment ?? 'none'})
              has no policy in the configuration: ask FinOps.
            </Text>
          ) : (
            <>
              <Flex direction="column" gap="1">
                {/* Text, not a number control: the library's number field reports a value only on leaving it, and the
                    warnings and the button below follow each key. */}
                <TextField
                  label="Monthly threshold"
                  inputMode="decimal"
                  value={threshold}
                  onChange={setThreshold}
                  isInvalid={notANumber || !!fieldError}
                  aria-describedby={`${titleId}-t`}
                />
                {/* Primary colour: the secondary one is under 4.5:1 on the dark dialog. */}
                <Text as="p" id={`${titleId}-t`} variant="body-small">
                  Self-service between {money(env.minSelfServiceThreshold)} and{' '}
                  {money(env.maxSelfServiceThreshold)}.
                </Text>
                {/* Alerts, not red text: the danger text colour is under 4.5:1 on the dialog. */}
                {notANumber && (
                  <Alert
                    role="alert"
                    status="danger"
                    title="Enter an amount in digits, for example 1500.50."
                  />
                )}
                {fieldError && <Alert status="danger" title={fieldError} />}
              </Flex>
              {aboveCeiling && (
                <>
                  <Text as="p">
                    This amount is above the self-service ceiling: it becomes an
                    exception request that FinOps decides.
                  </Text>
                  <TextAreaField
                    label="Justification"
                    value={justification}
                    maxLength={2000}
                    onChange={setJustification}
                  />
                </>
              )}
              <Select
                label="Cap mode"
                options={[
                  { value: 'SOFT', label: 'Soft (alerts only)' },
                  ...(hardAllowed
                    ? [{ value: 'HARD', label: 'Hard (stops spend)' }]
                    : []),
                ]}
                value={capMode}
                onChange={key => {
                  setCapMode(key as 'SOFT' | 'HARD');
                  setConfirmed(false);
                }}
              />
              {hard && (
                <>
                  <TextField
                    label="Hard-cap margin (%)"
                    inputMode="numeric"
                    value={margin}
                    onChange={v => {
                      setMargin(v);
                      setConfirmed(false);
                    }}
                    isInvalid={marginNotWhole}
                  />
                  {marginNotWhole && (
                    <Alert
                      role="alert"
                      status="danger"
                      title="Enter a whole number."
                    />
                  )}
                  <Alert
                    role="alert"
                    status="danger"
                    title={hardCapImpact(
                      settings.enforcementProvider,
                      money(hardCapAmount(amount || 0, marginPct || 0)),
                    )}
                  />
                  <Checkbox isSelected={confirmed} onChange={setConfirmed}>
                    I understand the impact of the hard cap.
                  </Checkbox>
                </>
              )}
              <Checkbox isSelected={pacing} onChange={setPacing}>
                Pacing alerts
              </Checkbox>
            </>
          )}
          {result && (
            <Alert
              role={result.kind === 'ok' ? 'status' : 'alert'}
              status={result.kind === 'ok' ? 'success' : 'danger'}
              icon
              title={result.text}
            />
          )}
        </Flex>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onPress={props.onClose}>
          Close
        </Button>
        <Button
          isDisabled={!valid || busy}
          onPress={() => {
            save();
          }}
        >
          {aboveCeiling ? 'Request exception' : 'Save'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
