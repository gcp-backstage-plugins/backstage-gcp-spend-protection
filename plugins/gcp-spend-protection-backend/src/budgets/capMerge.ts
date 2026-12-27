/**
 * What a merge of the budget file does to the cap (#96). A change request's state is gcp-core's
 * `getChangeRequestState` and the file is read with its `readFile` (`GcpGitOpsProvider`, gcp-core-node
 * `gitops/types.ts`). A value nobody saved in the plugin is never applied.
 */
import { LoggerService } from '@backstage/backend-plugin-api';
import {
  AuditLog,
  NotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { toMoney } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { Knex } from 'knex';
import {
  CapGateRow,
  CapProblem,
  ChangeRef,
  CapSetting,
  capSettingOf,
  appliesNothing,
  createCapGateStore,
  refusedRequest,
  sameCap,
} from '../store/CapGateStore';
import { createSpendStore } from '../store/SpendStore';

/** How often a file that was merged is read again for a change made by hand. */
const RECHECK_MS = 24 * 3_600_000;
/** The change requests remembered per project: the latest ones. */
const MAX_REQUESTS = 10;

export interface CapMergeDeps {
  knex: Knex;
  /** The budget file of a project on the base branch; undefined when there is none. */
  readFile(projectId: string): Promise<string | undefined>;
  /** gcp-core's `getChangeRequestState`. */
  stateOf(ref: ChangeRef): Promise<'open' | 'merged' | 'closed'>;
  audit: AuditLog;
  notifications?: NotificationProvider;
  recipients: string[];
  logger: LoggerService;
  now: () => Date;
}

const words = (s: CapSetting) =>
  s.capMode === 'HARD'
    ? `a hard cap of ${s.monthlyThreshold} ${s.currency} + ${s.hardCapMarginPct} %`
    : 'no hard cap';

/** Why the file does not hold this setting; null when it does. */
export function fileDiffers(
  content: string | undefined,
  setting: CapSetting,
): string | null {
  let file: any;
  try {
    file = content === undefined ? undefined : JSON.parse(content);
  } catch {
    return 'the budget file is not readable';
  }
  if (!file || typeof file !== 'object') return 'there is no budget file';
  const held = file.capMode === 'HARD' ? 'HARD' : 'SOFT';
  if (held !== setting.capMode) {
    return `the file holds ${
      held === 'HARD' ? 'a hard cap' : 'no hard cap'
    }, saved: ${words(setting)}`;
  }
  if (setting.capMode === 'SOFT') return null;
  const money = toMoney(setting.monthlyThreshold, setting.currency ?? '');
  return file.hardCapMarginPct === setting.hardCapMarginPct &&
    file.currencyCode === money.currencyCode &&
    file.amount?.units === money.units &&
    file.amount?.nanos === money.nanos
    ? null
    : `the file holds other figures than saved: ${words(setting)}`;
}

export function createCapMerge(deps: CapMergeDeps) {
  const { knex } = deps;
  const gate = createCapGateStore(knex);

  /** In one transaction, under the project's lock. */
  const locked = <T>(
    projectId: string,
    fn: (
      tx: ReturnType<typeof createCapGateStore>,
      saved: CapSetting,
      row: CapGateRow | undefined,
    ) => Promise<T>,
  ) =>
    knex.transaction(async trx => {
      const tx = createCapGateStore(trx);
      await tx.lock(projectId);
      const policy = await createSpendStore(trx).getPolicy(projectId);
      return fn(tx, capSettingOf(policy), await tx.get(projectId));
    });

  const tell = async (projectId: string, text: string) => {
    if (!deps.notifications || !deps.recipients.length) return;
    try {
      await deps.notifications.send({
        to: deps.recipients,
        subject: `Hard cap of ${projectId}`,
        text: `${projectId}: ${text}`,
        topic: 'spend.cap',
        severity: 'normal',
      });
    } catch {
      deps.logger.warn(`${projectId}: cap change not mailed`);
    }
  };

  const record = async (
    action: string,
    projectId: string,
    details: Record<string, unknown>,
  ) => {
    await deps.audit.append({
      actor: 'plugin:gcp-spend-protection',
      action,
      target: projectId,
      dryRun: false,
      details,
    });
  };

  /** A merge, or a file that already holds the setting, puts it in force: audited and mailed when it changes. */
  const apply = async (
    projectId: string,
    setting: CapSetting,
    url: string | undefined,
  ) => {
    const before = await locked(projectId, async (tx, saved, row) => {
      const held = row?.inForce ?? saved;
      await tx.put(
        projectId,
        {
          inForce: sameCap(setting, saved) ? null : setting,
          // Without a request, the file already holds the saved setting: newer than every request still out.
          requests: (row?.requests ?? [])
            .filter(r => r.ref.url !== url)
            .map(r => (url ? r : { ...r, superseded: true })),
          merged: setting,
          problem: null,
          checkedAt: deps.now(),
        },
        deps.now(),
      );
      return held;
    });
    if (sameCap(before, setting)) return;
    await record('cap.change.applied', projectId, {
      inForce: words(setting),
      before: words(before),
      ...(url ? { changeRequest: url } : {}),
    });
    await tell(
      projectId,
      `${words(setting)} is now in force, ${words(before)} before${
        url ? ` (change request ${url})` : ''
      }.`,
    );
  };

  const differs = async (projectId: string, problem: CapProblem) => {
    const news = await locked(projectId, async (tx, _saved, row) => {
      await tx.put(
        projectId,
        {
          requests: (row?.requests ?? []).filter(
            r => r.ref.url !== problem.url,
          ),
          problem,
          checkedAt: deps.now(),
        },
        deps.now(),
      );
      return row?.problem?.detail !== problem.detail;
    });
    if (!news) return;
    await record('cap.change.differs', projectId, { detail: problem.detail });
    await tell(
      projectId,
      `the budget file differs from what was saved: ${problem.detail}. The cap in force stays as it was; save the cap again, or set the file back to the saved values.`,
    );
  };

  const requestOf = async (projectId: string, url: string) =>
    (await gate.get(projectId))?.requests.find(r => r.ref.url === url);

  /** Every request proposed before this one applies nothing from now on, and that is said once. */
  const supersede = async (projectId: string, url: string) => {
    const older = await locked(projectId, async (tx, _saved, row) => {
      const at = row?.requests.findIndex(r => r.ref.url === url) ?? -1;
      if (at < 1) return [];
      const found = row!.requests.slice(0, at).filter(r => !appliesNothing(r));
      await tx.put(
        projectId,
        {
          requests: row!.requests.map((r, i) =>
            i < at ? { ...r, superseded: true } : r,
          ),
        },
        deps.now(),
      );
      return found;
    });
    for (const request of older) {
      await record('cap.change.cancelled', projectId, {
        changeRequest: request.ref.url,
        supersededBy: url,
      });
      await tell(
        projectId,
        `the change request ${request.ref.url} was proposed before ${url}, which is merged: merging it now applies nothing.`,
      );
    }
  };

  const merged = async (projectId: string, url: string) => {
    if (!(await requestOf(projectId, url))) return;
    await supersede(projectId, url);
    const request = await requestOf(projectId, url);
    if (!request) return;
    if (appliesNothing(request)) {
      await locked(projectId, async (tx, _saved, row) =>
        tx.put(
          projectId,
          { requests: row!.requests.filter(r => r.ref.url !== url) },
          deps.now(),
        ),
      );
      await record('cap.change.cancelled', projectId, {
        changeRequest: url,
        carried: words(request.setting),
      });
      await tell(
        projectId,
        `the change request ${url} was merged and applies nothing: a later save cancelled ${words(
          request.setting,
        )}. The cap in force stays as it was.`,
      );
      return;
    }
    const detail = fileDiffers(await deps.readFile(projectId), request.setting);
    if (detail) await differs(projectId, { kind: 'differs', url, detail });
    else await apply(projectId, request.setting, url);
  };

  /** Closed without a merge: nothing changes. It is read again, as it may be reopened. */
  const closed = async (projectId: string, url: string) => {
    const told = await locked(projectId, async (tx, saved, row) => {
      const request = row?.requests.find(r => r.ref.url === url);
      if (!request || request.state === 'closed') return undefined;
      const refused = !appliesNothing(request);
      await tx.put(
        projectId,
        {
          requests: row!.requests.map(r =>
            r.ref.url === url
              ? { ...r, state: 'closed' as const, resaved: false }
              : r,
          ),
          ...(refused
            ? {
                problem: {
                  kind: 'closed' as const,
                  url,
                  detail: `closed without a merge: ${words(request.setting)}`,
                  setting: request.setting,
                },
              }
            : {}),
        },
        deps.now(),
      );
      const held = row!.inForce ?? saved;
      return refused && !sameCap(held, request.setting)
        ? { setting: request.setting, held }
        : undefined;
    });
    if (!told) return;
    await record('cap.change.refused', projectId, { changeRequest: url });
    await tell(
      projectId,
      `the change request ${url} was closed without a merge: ${words(
        told.setting,
      )} is not applied, ${words(told.held)} stays in force.`,
    );
  };

  const reopened = async (projectId: string, url: string) =>
    locked(projectId, async (tx, _saved, row) =>
      tx.put(
        projectId,
        {
          requests: row!.requests.map(r =>
            r.ref.url === url
              ? { ...r, state: 'open' as const, resaved: false }
              : r,
          ),
          problem: row!.problem?.url === url ? null : row!.problem,
        },
        deps.now(),
      ),
    );

  const readAt = (projectId: string, url: string) =>
    locked(projectId, async (tx, _saved, row) =>
      tx.put(
        projectId,
        {
          requests: row!.requests.map(r =>
            r.ref.url === url ? { ...r, readAt: deps.now().toISOString() } : r,
          ),
        },
        deps.now(),
      ),
    );

  /** The files already merged: a change made by hand is said, never applied. */
  const checkFile = async (row: CapGateRow) => {
    const differing = row.problem?.kind === 'differs';
    const due =
      differing ||
      (!!row.merged &&
        (!row.checkedAt ||
          deps.now().getTime() - row.checkedAt.getTime() >= RECHECK_MS));
    // A request still out says what comes next.
    if (!due || row.requests.some(r => r.state === 'open')) return;
    const content = await deps.readFile(row.projectId);
    const saved = await locked(row.projectId, async (_tx, s) => s);
    // Said once: only the saved values, back in the file, end it.
    if (differing) {
      if (!fileDiffers(content, saved)) {
        await apply(row.projectId, saved, undefined);
      }
      return;
    }
    const detail = row.merged ? fileDiffers(content, row.merged) : null;
    if (detail) await differs(row.projectId, { kind: 'differs', detail });
    else {
      await gate.put(row.projectId, { checkedAt: deps.now() }, deps.now());
    }
  };

  return {
    /** The open change request carries this saved setting. */
    async proposed(projectId: string, setting: CapSetting, ref: ChangeRef) {
      await locked(projectId, (tx, _saved, row) =>
        tx.put(
          projectId,
          {
            requests: [
              ...(row?.requests ?? []).filter(r => r.ref.url !== ref.url),
              { setting, ref, state: 'open' as const },
            ].slice(-MAX_REQUESTS),
            problem: null,
          },
          deps.now(),
        ),
      );
    },
    /** The provider found nothing to change. */
    async unchanged(projectId: string, setting: CapSetting) {
      await apply(projectId, setting, undefined);
    },
    merged,
    closed,
    /** Every request that may still be merged, and every merged file, read again. */
    async recheck() {
      for (const row of await gate.list()) {
        try {
          const states = new Map<string, 'open' | 'merged' | 'closed'>();
          for (const request of row.requests) {
            const closedForGood =
              request.state === 'closed' && appliesNothing(request);
            const read = request.readAt ? Date.parse(request.readAt) : 0;
            if (closedForGood && deps.now().getTime() - read < RECHECK_MS) {
              continue;
            }
            states.set(request.ref.url, await deps.stateOf(request.ref));
            if (closedForGood) await readAt(row.projectId, request.ref.url);
          }
          // The newest merge first: it supersedes the ones proposed before it.
          for (const request of [...row.requests].reverse()) {
            if (states.get(request.ref.url) === 'merged') {
              await merged(row.projectId, request.ref.url);
            }
          }
          for (const request of row.requests) {
            const state = states.get(request.ref.url);
            if (state === 'closed') {
              await closed(row.projectId, request.ref.url);
            } else if (state === 'open' && request.state === 'closed') {
              await reopened(row.projectId, request.ref.url);
            }
          }
          const now = await gate.get(row.projectId);
          if (now) await checkFile(now);
        } catch (e) {
          deps.logger.warn(
            `${row.projectId}: budget file not read again: ${
              e instanceof Error ? e.name : 'error'
            }`,
          );
        }
      }
    },
  };
}

export type CapMerge = ReturnType<typeof createCapMerge>;

/**
 * At a start with the wait off (`writeHardCap` off, or `api` mode): a cap that waited applies; one refused in Git is not
 * applied, the cap before it stays until the next save. Each is logged and audited.
 */
export async function releaseCaps(deps: {
  knex: Knex;
  audit: AuditLog;
  logger: LoggerService;
  now: () => Date;
}): Promise<void> {
  const gate = createCapGateStore(deps.knex);
  const store = createSpendStore(deps.knex);
  for (const row of await gate.list()) {
    const saved = capSettingOf(await store.getPolicy(row.projectId));
    const held = row.inForce;
    if (!held || sameCap(held, saved)) {
      await gate.remove(row.projectId);
      continue;
    }
    const refused = !!refusedRequest(row.requests, saved);
    // Said at an earlier start: the cap stays held until the next save.
    if (refused && row.problem?.kept) continue;
    const action = refused ? 'cap.change.kept' : 'cap.change.applied';
    deps.logger.warn(
      refused
        ? `${row.projectId}: ${words(
            saved,
          )} was refused in Git and is not applied; ${words(
            held,
          )} stays until the next save`
        : `${row.projectId}: ${words(
            saved,
          )} waited for a merge and is applied, the wait being off`,
    );
    await deps.audit.append({
      actor: 'plugin:gcp-spend-protection',
      action,
      target: row.projectId,
      dryRun: false,
      details: { inForce: words(refused ? held : saved) },
    });
    if (refused) {
      await gate.put(
        row.projectId,
        {
          problem: {
            kind: 'closed',
            detail: 'refused, and kept with the wait off',
            url: refusedRequest(row.requests, saved)!.ref.url,
            setting: saved,
            kept: true,
          },
        },
        deps.now(),
      );
    } else await gate.remove(row.projectId);
  }
}
