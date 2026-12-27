/**
 * The exception requests FinOps has to decide (spec §5.2, #21): approve with an amount and an optional last day, or
 * reject with a reason. Nobody decides their own request. Shown to `gcp.spend.admin.manage` only.
 */
import { useCallback, useEffect, useId, useState } from 'react';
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
import { formatMoney, safeHref, statusLabel } from './view';

type Deciding = { request: ExceptionRequest; as: 'approve' | 'reject' };

/** Somebody else moved first: what is on screen is old. */
const STALE = ['ALREADY_DECIDED', 'REQUEST_CHANGED', 'NOT_FOUND'];

const messageOf = (e: unknown) =>
  e instanceof GcpSpendApiError ? e.message : 'the request did not go through';

const Icon = (props: { children: string }) => (
  <span aria-hidden="true">{props.children}</span>
);

export function ApprovalQueue(props: { onDecided: () => void }) {
  const api = useApi(gcpSpendApiRef);
  const [requests, setRequests] = useState<ExceptionRequest[]>();
  const [failed, setFailed] = useState<string>();
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const [deciding, setDeciding] = useState<Deciding>();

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
    load();
    props.onDecided();
  };

  return (
    <Flex direction="column" gap="2">
      <Text as="h2" variant="title-x-small" weight="bold">
        Requests to decide{requests?.length ? ` (${requests.length})` : ''}
      </Text>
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
          {...deciding}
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
          Asked by {r.requesterEmail} on {r.createdAt.slice(0, 10)}. Now{' '}
          {r.currentThreshold === null
            ? 'no threshold saved'
            : money(r.currentThreshold)}
          {r.ceiling === null ? '' : `, self-service up to ${money(r.ceiling)}`}
          .
        </Text>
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
        {r.ownRequest ? (
          <Text as="p" variant="body-small">
            Your own request: somebody else decides it.
          </Text>
        ) : (
          <Flex gap="2" style={{ flexWrap: 'wrap' }}>
            <Button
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
          </Flex>
        )}
      </Flex>
    </Box>
  );
}

function Decision(
  props: Deciding & {
    onClose: () => void;
    onDone: (ok: boolean, text: string) => void;
  },
) {
  const api = useApi(gcpSpendApiRef);
  const { request: r, as } = props;
  const untilId = useId();
  const [amount, setAmount] = useState(String(r.requestedThreshold));
  const [until, setUntil] = useState('');
  const [over, setOver] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string>();
  const approve = as === 'approve';
  const threshold = Number(amount.trim().replace(',', '.'));
  const valid = approve
    ? Number.isFinite(threshold) && threshold > 0 && (!r.changedSince || over)
    : !!reason.trim();

  const send = async () => {
    setBusy(true);
    setRefused(undefined);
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
          `Approved for ${r.projectId}: ${formatMoney(threshold, r.currency)}.${
            waitsForMerge
              ? ' The hard cap applies once its change request is merged.'
              : ''
          }`,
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
      setBusy(false);
      setRefused(messageOf(e));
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
        {approve ? 'Approve' : 'Reject'} the request of {r.projectId}
      </DialogHeader>
      <DialogBody style={{ overflowWrap: 'anywhere' }}>
        <Flex direction="column" gap="3">
          {approve ? (
            <>
              <TextField
                label="Monthly threshold"
                inputMode="decimal"
                value={amount}
                onChange={setAmount}
              />
              <TextField
                label="Holds until (optional)"
                aria-describedby={untilId}
                type={'date' as 'text'}
                value={until}
                onChange={setUntil}
              />
              {/* Primary colour: the field's own description is under 4.5:1 on the dark dialog. */}
              <Text as="p" id={untilId} variant="body-small">
                After this day, what was saved before comes back.
              </Text>
              {r.changedSince && (
                <Checkbox isSelected={over} onChange={setOver}>
                  Approve over the policy saved since this request
                </Checkbox>
              )}
            </>
          ) : (
            <TextAreaField
              label="Reason (sent to the requester)"
              value={reason}
              onChange={setReason}
              maxLength={2000}
            />
          )}
          {refused && (
            <Alert role="alert" status="danger" icon title={refused} />
          )}
        </Flex>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onPress={props.onClose}>
          Cancel
        </Button>
        <Button isDisabled={!valid} isPending={busy} onPress={() => send()}>
          {approve ? 'Confirm approval' : 'Confirm rejection'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
