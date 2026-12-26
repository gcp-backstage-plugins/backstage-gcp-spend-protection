/**
 * Configuration drawer of one project (issue #14, spec §4.1–§4.2): threshold, cap mode limited by the environment,
 * hard-cap margin with its impact warning and explicit confirmation, pacing alerts, and a justification above the
 * self-service ceiling, which turns the save into an exception request for FinOps (issue #17). The backend re-checks
 * every guardrail; its refusal (422) is shown next to the field, a pending request (409) is explained.
 */
import { useId, useState, useEffect } from 'react';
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
  Link,
  Select,
  Text,
  TextAreaField,
  TextField,
} from '@backstage/ui';
import { hardCapAmount } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { gcpSpendApiRef, GcpSpendApiError } from '../api/GcpSpendClient';
import type {
  CapPreview,
  PolicyChange,
  ProjectSpend,
  SpendSettings,
} from '../api/types';
import {
  formatMoney,
  guardrailMessage,
  hardCapImpact,
  capChangeText,
  safeHref,
  notEnforcedWarning,
  pausedAtOnce,
} from './view';
import { LiftCap } from './LiftCap';

/** What the number controls took: digits, with a decimal point for an amount. `Number()` alone takes `0x10`. */
const AMOUNT = /^\s*(\d+(\.\d*)?|\.\d+)\s*$/;
const WHOLE = /^\s*\d+\s*$/;

type Result = { kind: 'ok' | 'error'; text: string };

/** Why a channel receives nothing; a working or not yet synced one says nothing. */
const SILENT: Record<string, string> = {
  UNVERIFIED: 'its notification channel is not verified',
  DISABLED: 'its notification channel is disabled',
  MISSING: 'the notification channel no longer exists',
  NOT_ACCEPTED: 'the notification channel is not allowed',
};

const lines = (text: string) => text.split(/[\s,;]+/).filter(Boolean);
const RECIPIENT_FIELDS = [
  'alertContacts',
  'alertChannels',
  'disableDefaultRecipients',
] as const;
type RecipientField = (typeof RECIPIENT_FIELDS)[number];

/** The recipient fields the user changed and has not saved; the others show, and leave, what is stored. */
interface Edits {
  contacts?: string;
  channels?: string;
  disableDefaults?: boolean;
}

/** What would stay up in this project, asked when a hard cap is chosen. */
function WorkloadPreview(props: { projectId: string }) {
  const api = useApi(gcpSpendApiRef);
  const [preview, setPreview] = useState<CapPreview | null | 'failed'>(null);
  useEffect(() => {
    let current = true;
    api.capPreview(props.projectId).then(
      r => current && setPreview(r.preview),
      () => current && setPreview('failed'),
    );
    return () => {
      current = false;
    };
  }, [api, props.projectId]);
  if (!preview) return null;
  if (preview === 'failed') {
    return (
      <Alert
        status="warning"
        title="What would stay up in this project could not be checked."
      />
    );
  }
  const up = preview.wouldStayUp
    .map(u => `${u.count} with ${u.reason}`)
    .join(', ');
  return (
    <Alert
      status={up || preview.partial ? 'warning' : 'info'}
      title={[
        `Now, ${preview.wouldStop} resource(s) would be stopped.`,
        up ? `Would stay up: ${up}.` : '',
        preview.partial ? 'Not everything could be listed.' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    />
  );
}

/** What the budget does now with its default recipients, as of the latest sync. */
function defaultRecipientsText(project: ProjectSpend): string {
  const who = 'The billing account administrators and users';
  if (project.defaultRecipientsDisabled) {
    return `${who} do not receive these alerts. They get them back if no contact or channel works.`;
  }
  return project.disableDefaultRecipients
    ? `${who} still receive these alerts until the change is synced with a contact or channel that works.`
    : `${who} receive these alerts too.`;
}

export function PolicyDrawer(props: {
  project: ProjectSpend;
  settings: SpendSettings;
  onClose: () => void;
  /** May answer once the project is read again. */
  onSaved: () => void | Promise<void>;
}) {
  const { project, settings } = props;
  const api = useApi(gcpSpendApiRef);
  const titleId = useId();
  const env = project.environment
    ? settings.environments[project.environment]
    : undefined;
  const currency = project.policy?.currency ?? settings.currency;
  const money = (v: number) => formatMoney(v, currency);
  const requestLink = safeHref(
    project.capChange?.changeRequestUrl ?? project.capChange?.openRequest?.url,
  );
  /** A cap that stops the project, or would at its crossing, whatever the form now says. */
  const capHolds =
    project.capChange?.inForce.capMode === 'HARD' ||
    !!project.hardCap?.enforced ||
    ['applying', 'enforced', 'unknown', 'lift_unconfirmed'].includes(
      project.cap?.status ?? '',
    );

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
  // Offered only when the backend sent the project's contacts: the caller may see and change them.
  const offered = settings.alertContacts?.enabled
    ? project.alertContacts
    : undefined;
  // The budget file of `gitops` mode carries the typed addresses, and nothing else of the recipients.
  const inGit = settings.mutationMode === 'gitops';
  const storedContacts = (offered ?? []).map(c => c.email).join('\n');
  const [edits, setEdits] = useState<Edits>({});
  const edit = (change: Edits) => setEdits(e => ({ ...e, ...change }));
  const contacts = edits.contacts ?? storedContacts;
  const [refusal, setRefusal] = useState<{
    field: RecipientField;
    text: string;
  }>();
  const refused = (field: RecipientField) =>
    refusal?.field === field ? refusal.text : undefined;
  const contactsError = refused('alertContacts');
  const channelsError = refused('alertChannels');
  const defaultsError = refused('disableDefaultRecipients');
  const storedChannels = (project.alertChannels ?? [])
    .map(c => c.name)
    .join('\n');
  const channels = edits.channels ?? storedChannels;
  const storedDisable = project.disableDefaultRecipients ?? false;
  const disableDefaults = edits.disableDefaults ?? storedDisable;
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
  // Why the typed amount cannot be saved, said at the field. A blank field says nothing.
  let amountError: string | undefined;
  if (notANumber)
    amountError = 'Enter an amount in digits, for example 1500.50.';
  else if (threshold.trim() !== '' && amount <= 0)
    amountError = 'Enter an amount above 0.';
  else if (!Number.isFinite(amount)) amountError = 'This amount is too large.';
  const thresholdError = amountError ?? fieldError;
  const aboveCeiling =
    !!env && !isFinOps && !amountError && amount > env.maxSelfServiceThreshold;
  const hard = capMode === 'HARD';
  let marginError: string | undefined;
  if (margin.trim() !== '' && !WHOLE.test(margin))
    marginError = 'Enter a whole number.';
  else if (!Number.isFinite(marginPct))
    marginError = 'This margin is too large.';
  // A stored hard cap stays named where it is no longer offered; saving it still needs the confirmation.
  const storedHardNotOffered =
    !hardAllowed && project.policy?.capMode === 'HARD';
  const valid =
    !!env &&
    threshold.trim() !== '' &&
    !amountError &&
    (!hard ||
      (confirmed &&
        !marginError &&
        Number.isInteger(marginPct) &&
        marginPct >= 0)) &&
    (!aboveCeiling || justification.trim() !== '');

  async function restoreAmount() {
    setBusy(true);
    setResult(undefined);
    try {
      await api.restoreBudgetAmount(project.projectId);
      setResult({
        kind: 'ok',
        text: "Asked: the next budget sync writes Backstage's amount.",
      });
      await props.onSaved();
    } catch (e) {
      setResult({
        kind: 'error',
        text:
          e instanceof GcpSpendApiError
            ? e.message
            : 'The amount could not be put back.',
      });
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setFieldError(undefined);
    setRefusal(undefined);
    setResult(undefined);
    const change: PolicyChange = {
      monthlyThreshold: amount,
      capMode,
      ...(hard ? { hardCapMarginPct: marginPct, hardCapConfirmed: true } : {}),
      ...(aboveCeiling ? { justification: justification.trim() } : {}),
      pacingEnabled: pacing,
      // Sent only when edited: an untouched field never overwrites what someone else saved meanwhile. The switch
      // only from who is shown it.
      ...(offered && edits.contacts !== undefined && contacts !== storedContacts
        ? { alertContacts: lines(contacts) }
        : {}),
      ...(offered && edits.channels !== undefined && channels !== storedChannels
        ? { alertChannels: lines(channels) }
        : {}),
      ...(offered &&
      edits.disableDefaults !== undefined &&
      disableDefaults !== storedDisable
        ? { disableDefaultRecipients: disableDefaults }
        : {}),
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
      await props.onSaved();
      // Saved: these fields show what is stored again; what was typed meanwhile stays.
      setEdits(now => ({
        contacts: now.contacts === edits.contacts ? undefined : now.contacts,
        channels: now.channels === edits.channels ? undefined : now.channels,
        disableDefaults:
          now.disableDefaults === edits.disableDefaults
            ? undefined
            : now.disableDefaults,
      }));
    } catch (e) {
      if (e instanceof GcpSpendApiError && e.status === 422) {
        setFieldError(guardrailMessage(String(e.details?.reason ?? e.code)));
      } else if (
        e instanceof GcpSpendApiError &&
        RECIPIENT_FIELDS.includes(e.details?.field as RecipientField)
      ) {
        const field = e.details!.field as RecipientField;
        setRefusal({ field, text: e.message.replace(`${field}: `, '') });
      } else if (e instanceof GcpSpendApiError) {
        setResult({ kind: 'error', text: e.message });
      } else {
        setResult({ kind: 'error', text: 'The change could not be saved.' });
      }
    } finally {
      setBusy(false);
    }
  }

  async function restore() {
    setBusy(true);
    try {
      await api.restoreCapAmount(project.projectId);
      setResult({ kind: 'ok', text: 'The spend caps were restored.' });
      await props.onSaved();
    } catch (e) {
      setResult({
        kind: 'error',
        text:
          e instanceof GcpSpendApiError
            ? e.message
            : 'The spend caps could not be restored.',
      });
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
          <LiftCap
            project={project}
            settings={settings}
            onSaved={props.onSaved}
          />
          {project.budgetDifference && (
            <Flex direction="column" gap="1">
              <Alert
                status="warning"
                title={`Google's budget holds ${
                  project.budgetDifference.google
                }, changed outside Backstage. Backstage holds ${money(
                  project.budgetDifference.backstage,
                )}: the plugin's alerts and hard cap use that amount, Google's own alert e-mails, and the budget alerts raised from Google's Pub/Sub notifications follow Google's. Saving a new amount replaces Google's.`}
              />
              <Button
                variant="secondary"
                isPending={busy}
                onPress={restoreAmount}
              >
                Put Backstage&apos;s amount back
              </Button>
            </Flex>
          )}
          {project.capChange && (
            <Flex direction="column" gap="1">
              <Alert
                status="warning"
                title={capChangeText(project, currency) ?? ''}
              />
              {requestLink && (
                <Link href={requestLink} target="_blank">
                  Open the change request
                </Link>
              )}
            </Flex>
          )}
          {capMode === 'SOFT' && capHolds && (
            <Alert
              status="warning"
              title={`A hard cap is in force on this project${
                settings.capAppliesOn === 'merge'
                  ? ', and turning it soft waits for the merge of the change request'
                  : ''
              }. To stop it at once, lift the cap: an owner with configure access to this project can, or FinOps (only FinOps where the environment keeps hard caps to FinOps). ${
                project.lift
                  ? 'The button is at the top of this panel.'
                  : 'Once it stops something, a "Lift the cap" button appears at the top of this panel.'
              }`}
            />
          )}
          {!project.lift && project.cap?.note && (
            <Alert status="warning" title={project.cap.note} />
          )}
          {/* Whatever the form says: what Google can still do to this project. */}
          {!!project.armedAtGoogle?.length && (
            <Alert
              status="danger"
              title={`A cap is still armed at Google for ${project.armedAtGoogle.join(
                ', ',
              )}: Google can pause it.`}
            />
          )}
          {!!project.changedInGoogle?.length && (
            <Flex direction="column" gap="1">
              <Alert
                status="warning"
                title={`Changed in Google and kept: ${project.changedInGoogle
                  .map(
                    c =>
                      `${c.service}: ${money(c.amount)} here, ${
                        c.googleAmount === null
                          ? 'no cap'
                          : money(c.googleAmount)
                      } in Google`,
                  )
                  .join('; ')}.`}
              />
              <Button variant="secondary" isDisabled={busy} onPress={restore}>
                Restore the Google spend caps
              </Button>
            </Flex>
          )}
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
                  isInvalid={!!thresholdError}
                  aria-describedby={
                    thresholdError
                      ? `${titleId}-te ${titleId}-t`
                      : `${titleId}-t`
                  }
                />
                {/* Primary colour: the secondary one is under 4.5:1 on the dark dialog. */}
                <Text as="p" id={`${titleId}-t`} variant="body-small">
                  Self-service between {money(env.minSelfServiceThreshold)} and{' '}
                  {money(env.maxSelfServiceThreshold)}.
                </Text>
                {/* Alerts, not red text: the danger text colour is under 4.5:1 on the dialog. */}
                {thresholdError && (
                  <div id={`${titleId}-te`}>
                    <Alert
                      role="alert"
                      status="danger"
                      title={thresholdError}
                    />
                  </div>
                )}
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
                  ...(storedHardNotOffered
                    ? [
                        {
                          value: 'HARD',
                          label: 'Hard (current mode, not offered here)',
                        },
                      ]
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
                    isInvalid={!!marginError}
                    aria-describedby={marginError ? `${titleId}-me` : undefined}
                  />
                  {marginError && (
                    <div id={`${titleId}-me`}>
                      <Alert role="alert" status="danger" title={marginError} />
                    </div>
                  )}
                  <Alert
                    role="alert"
                    status="danger"
                    title={[
                      // What holds for this project, when it says more than the installation.
                      notEnforcedWarning(
                        project.hardCap?.enforced === false
                          ? project.hardCap
                          : settings.hardCapEnforcement,
                      ),
                      settings.enforcementProblems?.length
                        ? `Wrong: ${settings.enforcementProblems.join(', ')}.`
                        : '',
                      settings.capAppliesOn === 'merge'
                        ? 'A hard cap takes effect when the change request is merged. A lift is immediate.'
                        : 'A hard cap applies as soon as it is saved.',
                      hardCapImpact(
                        settings.enforcementProvider,
                        money(hardCapAmount(amount || 0, marginPct || 0)),
                      ),
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  />
                  {settings.enforcementProvider === 'gcp-native-spend-cap' &&
                    !marginError &&
                    pausedAtOnce(
                      project,
                      hardCapAmount(amount || 0, marginPct || 0),
                    ).length > 0 && (
                      <Alert
                        status="warning"
                        title={`Google will pause at once: ${pausedAtOnce(
                          project,
                          hardCapAmount(amount || 0, marginPct || 0),
                        ).join(
                          ', ',
                        )}. The gross cost of this month is already at or above this amount.`}
                      />
                    )}
                  {settings.enforcementProvider === 'gcp-native-spend-cap' &&
                    project.grossUnchecked && (
                      <Alert
                        status="info"
                        title="Whether Google would pause a service at once cannot be checked: the billing export is not read."
                      />
                    )}
                  {settings.enforcementProvider ===
                    'reversible-workload-stop' && (
                    <WorkloadPreview projectId={project.projectId} />
                  )}
                  {project.hardCapBlocker && (
                    <Alert
                      status="warning"
                      title={
                        {
                          environment_unknown:
                            "Saved now, this hard cap would not be applied: gcp-core's inventory gives the project no environment.",
                          environment_changed:
                            "Saved now, this hard cap would not be applied: gcp-core's inventory gives the project another environment.",
                          not_allowed:
                            'Saved now, this hard cap would not be applied: the project is not in the list of projects that may be capped.',
                          excluded:
                            'Saved now, this hard cap would not be applied: the project is excluded from caps by a label.',
                        }[project.hardCapBlocker]
                      }
                    />
                  )}
                  <Checkbox isSelected={confirmed} onChange={setConfirmed}>
                    I understand the impact of the hard cap.
                  </Checkbox>
                </>
              )}
              <Checkbox isSelected={pacing} onChange={setPacing}>
                Pacing alerts
              </Checkbox>
              {offered && settings.alertContacts && (
                <Flex direction="column" gap="1">
                  <TextAreaField
                    label="Alert contacts (e-mail addresses)"
                    value={contacts}
                    onChange={v => edit({ contacts: v })}
                    isInvalid={!!contactsError}
                    aria-describedby={
                      contactsError
                        ? `${titleId}-ce ${titleId}-c`
                        : `${titleId}-c`
                    }
                  />
                  <Text as="p" id={`${titleId}-c`} variant="body-small">
                    One per line, at most {settings.alertContacts.max} on a
                    budget, of{' '}
                    {settings.alertContacts.allowedDomains.join(', ')}. Each
                    receives the budget's alert e-mails: add only people who
                    expect them.
                  </Text>
                  {inGit && !!project.apiModeContacts && (
                    <Alert
                      status="info"
                      title={`Saving contacts here replaces the ${
                        project.apiModeContacts
                      } ${
                        project.apiModeContacts === 1 ? 'address' : 'addresses'
                      } kept from api mode, which are not in the budget file.`}
                    />
                  )}
                  {inGit && (
                    <Alert
                      status="warning"
                      title="These addresses are written to the Git repository of the budget files: everyone who can read it sees them, and its history keeps them."
                    />
                  )}
                  {contactsError && (
                    <div id={`${titleId}-ce`}>
                      <Alert
                        role="alert"
                        status="danger"
                        title={contactsError}
                      />
                    </div>
                  )}
                  {!inGit && (
                    <>
                      <TextAreaField
                        label="Existing notification channels (names)"
                        value={channels}
                        onChange={v => edit({ channels: v })}
                        isInvalid={!!channelsError}
                        aria-describedby={
                          channelsError
                            ? `${titleId}-che ${titleId}-ch`
                            : `${titleId}-ch`
                        }
                      />
                      <Text as="p" id={`${titleId}-ch`} variant="body-small">
                        One per line, as projects/…/notificationChannels/…:
                        e-mail channels that already exist in the channel
                        project. They are linked, never changed, and count in
                        the same limit.
                      </Text>
                      {channelsError && (
                        <div id={`${titleId}-che`}>
                          <Alert
                            role="alert"
                            status="danger"
                            title={channelsError}
                          />
                        </div>
                      )}
                      <Checkbox
                        isSelected={disableDefaults}
                        onChange={v => edit({ disableDefaults: v })}
                      >
                        Stop e-mailing the billing account administrators and
                        users
                      </Checkbox>
                      <Text as="p" variant="body-small">
                        Without them, no billing administrator will be told by
                        e-mail when this project overspends: only the contacts
                        and channels above receive the budget&apos;s alerts.
                        FinOps sees that they are off, and the change is
                        audited.
                      </Text>
                      {defaultsError && (
                        <Alert
                          role="alert"
                          status="danger"
                          title={defaultsError}
                        />
                      )}
                      <Text as="p" variant="body-small">
                        {defaultRecipientsText(project)}
                      </Text>
                      {[
                        ...offered.map(c => ({ id: c.email, state: c.state })),
                        ...(project.alertChannels ?? []).map(c => ({
                          id: c.name,
                          state: c.state,
                        })),
                      ]
                        .filter(c => c.state && SILENT[c.state])
                        .map(c => (
                          <Alert
                            key={c.id}
                            status="warning"
                            title={`${c.id} receives nothing: ${
                              SILENT[c.state!]
                            }.`}
                          />
                        ))}
                    </>
                  )}
                </Flex>
              )}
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
          isDisabled={!valid}
          // Pending, not disabled: a disabled button loses the focus, and Escape would no longer close the drawer.
          isPending={busy}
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
