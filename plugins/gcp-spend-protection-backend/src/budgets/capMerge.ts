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
  CapSetting,
  capSettingOf,
  createCapGateStore,
  sameCap,
} from '../store/CapGateStore';
import { createSpendStore } from '../store/SpendStore';

/** How often a file that was merged is read again for a change made by hand. */
const RECHECK_MS = 24 * 3_600_000;

export interface CapMergeDeps {
  knex: Knex;
  /** The budget file of a project on the base branch; undefined when there is none. */
  readFile(projectId: string): Promise<string | undefined>;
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

  /** A merge, or a file that already holds the setting, puts it in force. */
  const apply = async (
    projectId: string,
    setting: CapSetting,
    url: string | undefined,
  ) => {
    const changed = await locked(projectId, async (tx, saved, row) => {
      const before = row?.inForce;
      await tx.put(
        projectId,
        {
          inForce: sameCap(setting, saved) ? null : setting,
          proposed: null,
          merged: setting,
          problem: null,
          checkedAt: deps.now(),
        },
        deps.now(),
      );
      return !!before;
    });
    if (changed) {
      await record('cap.change.applied', projectId, {
        inForce: words(setting),
        ...(url ? { changeRequest: url } : {}),
      });
    }
  };

  const differs = async (projectId: string, problem: CapProblem) => {
    const news = await locked(projectId, async (tx, _saved, row) => {
      await tx.put(
        projectId,
        { proposed: null, problem, checkedAt: deps.now() },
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

  return {
    /** The open change request carries this saved setting. */
    async proposed(projectId: string, setting: CapSetting, url: string) {
      await locked(projectId, tx =>
        tx.put(
          projectId,
          { proposed: { setting, url }, problem: null },
          deps.now(),
        ),
      );
    },
    /** The provider found nothing to change. */
    async unchanged(projectId: string, setting: CapSetting) {
      await apply(projectId, setting, undefined);
    },
    /** The request was merged: read what was merged before it counts. Throws when the host cannot be read. */
    async merged(projectId: string, url: string) {
      const row = await gate.get(projectId);
      if (row?.proposed?.url !== url) return;
      const { setting } = row.proposed;
      const detail = fileDiffers(await deps.readFile(projectId), setting);
      if (detail) {
        await differs(projectId, { kind: 'differs', url, detail });
      } else await apply(projectId, setting, url);
    },
    /** Closed without a merge: nothing changes. */
    async closed(projectId: string, url: string) {
      const row = await gate.get(projectId);
      if (row?.proposed?.url !== url) return;
      const { setting } = row.proposed;
      const inForce = row.inForce;
      await locked(projectId, tx =>
        tx.put(
          projectId,
          {
            proposed: null,
            problem: {
              kind: 'closed',
              url,
              detail: `closed without a merge: ${words(setting)}`,
              setting,
            },
          },
          deps.now(),
        ),
      );
      if (!inForce) return;
      await record('cap.change.refused', projectId, { changeRequest: url });
      await tell(
        projectId,
        `the change request ${url} was closed without a merge: ${words(
          setting,
        )} is not applied, ${words(inForce)} stays in force.`,
      );
    },
    /** Once a day, the merged files are read again: a change made by hand is said, never applied. */
    async recheck(projectIds: readonly string[]) {
      for (const row of await gate.list(projectIds)) {
        const due =
          !!row.merged &&
          (!row.checkedAt ||
            deps.now().getTime() - row.checkedAt.getTime() >= RECHECK_MS);
        if (!due) continue;
        try {
          const content = await deps.readFile(row.projectId);
          const saved = await locked(row.projectId, async (_tx, s) => s);
          if (!fileDiffers(content, saved)) {
            await apply(row.projectId, saved, undefined);
            continue;
          }
          const detail = fileDiffers(content, row.merged!);
          if (detail) {
            await differs(row.projectId, { kind: 'differs', detail });
          } else {
            await gate.put(
              row.projectId,
              { checkedAt: deps.now() },
              deps.now(),
            );
          }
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
