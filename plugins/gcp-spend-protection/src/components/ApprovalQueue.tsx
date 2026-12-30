/**
 * The exception requests FinOps has to decide (spec §5.2, #21): approve with an amount and an optional last day, or
 * reject with a reason. One may decide their own request: it is recorded as such. Shown to `gcp.spend.admin.manage` only.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useApi } from '@backstage/frontend-plugin-api';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Flex,
  Link,
  Text,
  TextAreaField,
  TextField,
} from '@backstage/ui';
import { gcpSpendApiRef, GcpSpendApiError } from '../api/GcpSpendClient';
import type { ExceptionRequest } from '../api/types';
import {
  addDays,
  billingDay,
  hardCapAmount,
  hardCapReturns,
  stopsAt,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import {
  amountText,
  formatMoney,
  readAmount,
  safeHref,
  statusLabel,
} from './view';

const STOPPED = {
  stopping: 'A hard cap is stopping the project.',
  stopped: 'A hard cap has stopped the project: lift it.',
  unknown: 'A hard cap may have stopped the project: check it, then lift.',
  lift_unconfirmed:
    'The lift of its hard cap is not confirmed: the project may still be stopped.',
};

type Deciding = {
  request: ExceptionRequest;
  as: 'approve' | 'reject' | 'settle';
};

const HEADINGS = {
  approve: 'Approve the request of',
  reject: 'Reject the request of',
  settle: 'Already settled: the request of',
};
const CONFIRM = {
  approve: 'Confirm approval',
  reject: 'Confirm rejection',
  settle: 'Close the request',
};

/** Somebody else moved first: what is on screen is old. */
const STALE = ['ALREADY_DECIDED', 'REQUEST_CHANGED', 'NOT_FOUND'];

const messageOf = (e: unknown) =>
  e instanceof GcpSpendApiError ? e.message : 'the request did not go through';

const Icon = (props: { children: string }) => (
  <span aria-hidden="true">{props.children}</span>
);

export function ApprovalQueue(props: {
  onDecided: () => void;
  shadowMode?: boolean;
}) {
  const api = useApi(gcpSpendApiRef);
  const [requests, setRequests] = useState<ExceptionRequest[]>();
  const [failed, setFailed] = useState<string>();
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const [deciding, setDeciding] = useState<Deciding>();
  const heading = useRef<HTMLDivElement>(null);
  const [settled, setSettled] = useState(0);
  // The card that was decided is gone: the focus goes to the queue, which says what happened.
  useEffect(() => {
    if (settled) heading.current?.focus();
  }, [settled]);

  const load = useCallback(async () => {
    try {
      setRequests(await api.listExceptions());
      setFailed(undefined);
    } catch (e) {
      setFailed(messageOf(e));
    }
  }, [api]);
  useEffect(() => {
    load();
  }, [load]);

  const done = (ok: boolean, text: string) => {
    setDeciding(undefined);
    setNotice({ ok, text });
    load().then(() => setSettled(n => n + 1));
    props.onDecided();
  };

  return (
    <Flex direction="column" gap="2">
      <div ref={heading} tabIndex={-1}>
        <Text as="h2" variant="title-x-small" weight="bold">
          Requests to decide{requests?.length ? ` (${requests.length})` : ''}
        </Text>
      </div>
      {notice && (
        <Alert
          role={notice.ok ? 'status' : 'alert'}
          status={notice.ok ? 'success' : 'warning'}
          icon
          title={notice.text}
        />
      )}
      {failed && (
        <Alert
          role="alert"
          status="danger"
          icon
          title={`The requests could not be read: ${failed}`}
          customActions={
            <Button variant="secondary" onPress={() => load()}>
              Retry
            </Button>
          }
        />
      )}
      {!failed && requests?.length === 0 && (
        <Text as="p">No request is waiting.</Text>
      )}
      {!failed && !!requests?.length && (
        <Flex
          direction="column"
          gap="3"
          style={{ listStyle: 'none', padding: 0, margin: 0 }}
          role="list"
        >
          {requests.map(r => (
            <Item
              key={r.id}
              request={r}
              decide={as => {
                setNotice(undefined);
                setDeciding({ request: r, as });
              }}
            />
          ))}
        </Flex>
      )}
      {deciding && (
        <Decision
          key={`${deciding.as}-${deciding.request.id}`}
          as={deciding.as}
          // As last read: a refusal reads the list again.
          request={
            requests?.find(r => r.id === deciding.request.id) ??
            deciding.request
          }
          shadowMode={props.shadowMode}
          reload={load}
          onClose={() => setDeciding(undefined)}
          onDone={done}
        />
      )}
    </Flex>
  );
}

function Item(props: {
  request: ExceptionRequest;
  decide: (as: Deciding['as']) => void;
}) {
  const r = props.request;
  const money = (v: number) => formatMoney(v, r.currency);
  const settled = (
    <Button
      variant={r.givenByPolicy ? 'primary' : 'tertiary'}
      aria-label={`Close the request of ${r.projectId} as already settled`}
      onPress={() => props.decide('settle')}
    >
      Already settled
    </Button>
  );
  return (
    <Box
      role="listitem"
      p="3"
      style={{
        border: '1px solid var(--bui-border-2, currentColor)',
        borderRadius: 8,
        overflowWrap: 'anywhere',
      }}
    >
      <Flex direction="column" gap="1">
        <Text as="h3" weight="bold">
          {r.projectId}: {money(r.requestedThreshold)} a month,{' '}
          {statusLabel(r.requestedCapMode).toLowerCase()} cap
        </Text>
        <Text as="p" variant="body-small">
          Asked by {r.requesterEmail} on {r.createdAt.slice(0, 10)}.
          Environment: {r.environment ?? 'unknown'}.
        </Text>
        <Text as="p" variant="body-small">
          Now{' '}
          {r.currentThreshold === null
            ? 'no threshold saved'
            : money(r.currentThreshold)}
          {r.ceiling === null ? '' : `, self-service up to ${money(r.ceiling)}`}
          {r.currentStopsAt === null
            ? ''
            : `, hard cap stopping at ${money(r.currentStopsAt)}`}
          . Spent this month: {money(r.spendToDate)}.
        </Text>
        {r.requestedCapMode === 'HARD' && r.requestedMarginPct !== null && (
          <Text as="p" variant="body-small">
            Hard cap asked with a margin of {r.requestedMarginPct}%: the project
            would stop at{' '}
            {money(hardCapAmount(r.requestedThreshold, r.requestedMarginPct))}.
          </Text>
        )}
        {!r.environmentKnown && (
          <Alert
            status="warning"
            icon
            title="The project inventory cannot be read: you can reject; an approval may be refused."
          />
        )}
        <Text as="p" variant="body-small">
          Why: {r.justification}
        </Text>
        {r.ticketKey && (
          <Text as="p" variant="body-small">
            Ticket:{' '}
            {safeHref(r.ticketUrl) ? (
              <Link href={safeHref(r.ticketUrl)} target="_blank">
                {r.ticketKey}
              </Link>
            ) : (
              r.ticketKey
            )}
          </Text>
        )}
        {r.changedSince && (
          <Alert
            status="warning"
            icon
            title="The policy was saved since this request."
          />
        )}
        {r.ownRequest && (
          <Text as="p" variant="body-small">
            Your own request: your decision is recorded as such in the audit
            log.
          </Text>
        )}
        <Flex direction="column" gap="2">
          {r.stoppedBy && (
            <Alert status="warning" icon title={STOPPED[r.stoppedBy]} />
          )}
          {r.givenByPolicy && (
            <Alert
              status="info"
              icon
              title="The policy in force already gives what is asked: close it as already settled."
            />
          )}
          <Flex gap="2" style={{ flexWrap: 'wrap' }}>
            {r.givenByPolicy && settled}
            <Button
              variant={r.givenByPolicy ? 'secondary' : 'primary'}
              aria-label={`Approve the request of ${r.projectId}`}
              onPress={() => props.decide('approve')}
            >
              <Icon>✓</Icon> Approve
            </Button>
            <Button
              variant="secondary"
              aria-label={`Reject the request of ${r.projectId}`}
              onPress={() => props.decide('reject')}
            >
              <Icon>✕</Icon> Reject
            </Button>
            {!r.givenByPolicy && settled}
          </Flex>
        </Flex>
      </Flex>
    </Box>
  );
}

function Decision(
  props: Deciding & {
    shadowMode?: boolean;
    reload: () => Promise<void>;
    onClose: () => void;
    onDone: (ok: boolean, text: string) => void;
  },
) {
  const api = useApi(gcpSpendApiRef);
  const { request: r, as } = props;
  const untilId = useId();
  const [amount, setAmount] = useState(amountText(r.requestedThreshold));
  const [until, setUntil] = useState('');
  const [over, setOver] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ text: string; n: number }>();
  const afterRefusal = useRef<HTMLDivElement>(null);
  const approve = as === 'approve';
  const read = readAmount(amount);
  const threshold = read.error ? undefined : read.amount;
  const late = !!until && until > r.lastDayMax;
  const valid = {
    approve: threshold !== undefined && !late && (!r.changedSince || over),
    reject: !!reason.trim(),
    settle: r.givenByPolicy || !!reason.trim(),
  }[as];
  const money = (v: number) => formatMoney(v, r.currency);
  const stops =
    approve &&
    threshold !== undefined &&
    r.requestedCapMode === 'HARD' &&
    r.requestedMarginPct !== null
      ? hardCapAmount(threshold, r.requestedMarginPct)
      : null;
  // What the last day will bring back, read as the mails and the restoration read it.
  const returns =
    approve && until && threshold !== undefined
      ? hardCapReturns(
          [
            ...r.exceptions.running.map(e => ({
              expiresOn: e.expiresOn,
              values: e,
            })),
            {
              expiresOn: until,
              values: {
                monthlyThreshold: threshold,
                capMode: r.requestedCapMode,
                hardCapMarginPct: r.requestedMarginPct,
              },
            },
          ],
          r.exceptions.base,
          billingDay(new Date()),
        )
      : [];

  // The choice the refusal asks for, or else what it says.
  useEffect(() => {
    if (!refused) return;
    const choice = afterRefusal.current?.querySelector('input');
    (choice ?? afterRefusal.current)?.focus();
  }, [refused]);

  const send = async () => {
    setBusy(true);
    try {
      if (approve) {
        const { waitsForMerge } = await api.approveException(r.id, {
          version: r.version,
          monthlyThreshold: threshold,
          ...(until ? { expiresOn: until } : {}),
          ...(over ? { overChange: true } : {}),
        });
        props.onDone(
          true,
          `Approved for ${r.projectId}: ${money(threshold!)}.${
            waitsForMerge
              ? ' The hard cap applies once its change request is merged.'
              : ''
          }`,
        );
      } else if (as === 'settle') {
        await api.settleException(r.id, {
          version: r.version,
          given: r.givenByPolicy,
          ...(r.givenByPolicy ? {} : { reason: reason.trim() }),
        });
        props.onDone(
          true,
          `Closed for ${r.projectId}. The requester is mailed.`,
        );
      } else {
        await api.rejectException(r.id, {
          version: r.version,
          reason: reason.trim(),
        });
        props.onDone(true, `Rejected for ${r.projectId}.`);
      }
    } catch (e) {
      if (e instanceof GcpSpendApiError && STALE.includes(e.code)) {
        props.onDone(false, messageOf(e));
        return;
      }
      await props.reload();
      setBusy(false);
      setRefused(before => ({ text: messageOf(e), n: (before?.n ?? 0) + 1 }));
    }
  };

  return (
    <Dialog
      isOpen
      isDismissable={false}
      onOpenChange={open => {
        if (!open) props.onClose();
      }}
      width={420}
      style={{ maxWidth: '100vw' }}
    >
      <DialogHeader>
        {HEADINGS[as]} {r.projectId}
      </DialogHeader>
      <DialogBody style={{ overflowWrap: 'anywhere' }}>
        <Flex direction="column" gap="3">
          {props.shadowMode && (
            <Alert
              status="info"
              icon
              title="Shadow mode: the decision is recorded in Backstage; nothing is written outside it and no cap acts."
            />
          )}
          {r.ownRequest && (
            <Alert
              status="info"
              icon
              title="This is your own request: your decision is recorded as such in the audit log."
            />
          )}
          {approve && (
            <>
              <TextField
                label="Monthly threshold"
                inputMode="decimal"
                value={amount}
                onChange={setAmount}
                isInvalid={!!read.error}
              />
              {read.error ? (
                <Alert role="alert" status="danger" title={read.error} />
              ) : (
                <Text as="p" variant="body-small">
                  {threshold === undefined
                    ? 'Type the amount to approve.'
                    : `Read as ${money(threshold)} a month.`}{' '}
                  Spent this month: {money(r.spendToDate)}.
                  {stops === null
                    ? ''
                    : ` The project stops at ${money(stops)}.`}
                </Text>
              )}
              {stops !== null && r.spendToDate >= stops && (
                <Alert
                  role="alert"
                  status="danger"
                  icon
                  title="This hard cap is under what is already spent: the project is stopped at the next cap run."
                />
              )}
              <TextField
                label="Holds until (optional)"
                aria-describedby={untilId}
                type={'date' as 'text'}
                value={until}
                onChange={setUntil}
              />
              {/* Primary colour: the field's own description is under 4.5:1 on the dark dialog. */}
              <Text as="p" id={untilId} variant="body-small">
                After this day, what was saved before comes back. The furthest
                day is {r.lastDayMax}.
              </Text>
              {late && (
                <Alert
                  role="alert"
                  status="danger"
                  title={`Choose a day up to ${r.lastDayMax}.`}
                />
              )}
              {returns.map(back => (
                <Alert
                  key={back.day}
                  status="warning"
                  icon
                  title={`After ${addDays(
                    back.day,
                    -1,
                  )} the hard cap comes back: the project stops at ${money(
                    stopsAt(back.values)!,
                  )}.`}
                />
              ))}
            </>
          )}
          {as === 'settle' && (
            <>
              {r.stoppedBy && (
                <Alert status="warning" icon title={STOPPED[r.stoppedBy]} />
              )}
              <Text as="p">
                The policy stays as it is and the request leaves the queue.{' '}
                {r.givenByPolicy
                  ? 'The requester is mailed that the policy in force already gives it.'
                  : 'The policy in force does not give what is asked: the requester is mailed your reason, and reads it under My requests.'}
              </Text>
              {!r.givenByPolicy && (
                <TextAreaField
                  label="Reason (sent to the requester)"
                  value={reason}
                  onChange={setReason}
                  maxLength={2000}
                />
              )}
            </>
          )}
          {as === 'reject' && (
            <TextAreaField
              label="Reason (sent to the requester)"
              value={reason}
              onChange={setReason}
              maxLength={2000}
            />
          )}
          {refused && (
            <Alert role="alert" status="danger" icon title={refused.text} />
          )}
          <div ref={afterRefusal} tabIndex={-1}>
            {approve && r.changedSince && (
              <Checkbox isSelected={over} onChange={setOver}>
                Approve over the policy saved since this request
              </Checkbox>
            )}
          </div>
        </Flex>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onPress={props.onClose}>
          Cancel
        </Button>
        <Button isDisabled={!valid} isPending={busy} onPress={() => send()}>
          {CONFIRM[as]}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
