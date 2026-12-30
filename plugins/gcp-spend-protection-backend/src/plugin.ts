import { AsyncLocalStorage } from 'async_hooks';
import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import {
  createDatabaseAuditLog,
  createUserIdentityResolver,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  CUSTOM_PROVIDER_ID,
  DEFAULT_PACING_CONFIG,
  GCP_SPEND_PROTECTION_CONFIG_ROOT,
  GCP_SPEND_PROTECTION_PLUGIN_ID,
  gcpSpendPermissions,
  providerScope,
  readSpendProtectionConfig,
  budgetPath,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import {
  GcpSpendEnforcementProvider,
  gcpSpendEnforcementExtensionPoint,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';
import Router from 'express-promise-router';
import { createExceptionsRouter } from './api/exceptionsRouter';
import { sendDecisionMails } from './requests/decisionMail';
import { expireApprovals, remindReturningCaps } from './requests/exceptions';
import { createRequestDecisions } from './store/RequestDecisions';
import { quietNotifications } from './util/quietNotifications';
import { createProjectsRouter, RequestAccess } from './api/projectsRouter';
import { ALERT_RESOLVE_JOB, runAlertResolution } from './alerts/resolveJob';
import { runSpendScan, SPEND_SCAN_JOB } from './billing/spendScan';
import { createLockedTask } from './jobs/lockedTask';
import {
  DEFAULT_ENFORCE_CRON,
  capAmountOf,
  ENFORCE_JOB,
  FOLLOW_LIFTS_JOB,
  followLifts,
  liftProjectCap,
  restoreSpendCaps,
  runEnforcement,
} from './enforcement/enforceJob';
import {
  createDryRunProvider,
  createProviderRegistry,
} from './enforcement/providers';
import { createEnforcementView } from './enforcement/view';
import {
  createNativeSpendCapProvider,
  InventoryProject,
  NativeDeps,
  armedAmount,
  nativeProblem,
  reconcileProject,
} from './enforcement/nativeSpendCap';
import { createSimulatedSpendCapApi } from './enforcement/spendCapSimulator';
import { createWorkloadClients } from './enforcement/workloadClients';
import { createSimulatedWorkloadApi } from './enforcement/workloadSimulator';
import {
  createWorkloadStopProvider,
  previewWorkloads,
  workloadStopProblem,
} from './enforcement/workloadStop';
import { createWorkloadStopStore } from './store/WorkloadStopStore';
import { createNativeCapStore } from './store/NativeCapStore';
import { createWebhookProvider } from './enforcement/webhookProvider';
import { createCapStore } from './store/CapStore';
import { createOidcVerifier } from './pubsub/oidcVerifier';
import { createPushRouter } from './pubsub/pushRouter';
import { createChannelStore } from './store/ChannelStore';
import { createContactsStore } from './store/ContactsStore';
import { applyMigrations, AUDIT_TABLE } from './store/migrations';
import { createOutboxStore } from './store/OutboxStore';
import {
  capSettingOf,
  createCapGateStore,
  refusedRequest,
  withCapInForce,
} from './store/CapGateStore';
import { createCapMerge, releaseCaps } from './budgets/capMerge';
import {
  createGoogleBudgetsClient,
  createSimulatedBudgetsClient,
} from './budgets/budgetsClient';
import { budgetFileCap } from './budgets/budgetFileCap';
import {
  BUDGET_SYNC_JOB,
  contactsProject,
  runBudgetSync,
} from './budgets/budgetSyncJob';
import {
  createGoogleNotificationChannelsClient,
  createSimulatedNotificationChannelsClient,
} from './budgets/notificationChannelsClient';
import { assertBudgetWritersAreReal } from './budgets/writerGuard';
import {
  adoptLines,
  BudgetToAdopt,
  findBudgetsToAdopt,
} from './budgets/budgetsToAdopt';
import { installationOf } from './budgets/contactChannels';
import { errorSummary } from './util/errorSummary';
import {
  runRequestNotifications,
  SPEND_NOTIFY_JOB,
} from './requests/notifyJob';
import { createSpendStore } from './store/SpendStore';
import { createTransactionalWrites } from './store/transactionalWrites';

/**
 * Backend plugin of gcp-spend-protection (New Backend System). Routes are mounted under
 * `/api/gcp-spend-protection` and versioned `/v1` (SUITE.md §5).
 *
 * @public
 */
export const gcpSpendProtectionPlugin = createBackendPlugin({
  pluginId: GCP_SPEND_PROTECTION_PLUGIN_ID,
  register(env) {
    const added: GcpSpendEnforcementProvider[] = [];
    env.registerExtensionPoint(gcpSpendEnforcementExtensionPoint, {
      addProvider(provider) {
        if (!CUSTOM_PROVIDER_ID.test(provider.id)) {
          throw new Error(
            `Enforcement provider '${provider.id}': the id of an added provider starts with 'custom-'`,
          );
        }
        if (provider.reversible !== true) {
          throw new Error(
            `Enforcement provider '${provider.id}' is not reversible: a cap must be liftable`,
          );
        }
        if (added.some(p => p.id === provider.id)) {
          throw new Error(
            `Enforcement provider '${provider.id}' is added twice`,
          );
        }
        added.push(provider);
      },
    });
    env.registerInit({
      deps: {
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        auth: coreServices.auth,
        userInfo: coreServices.userInfo,
        permissions: coreServices.permissions,
        permissionsRegistry: coreServices.permissionsRegistry,
        database: coreServices.database,
        scheduler: coreServices.scheduler,
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        catalog: catalogServiceRef,
        gcpCore: gcpCoreServiceRef,
      },
      async init(deps) {
        const { httpRouter, httpAuth, permissions, logger } = deps;
        const knex = await deps.database.getClient();
        await applyMigrations(knex);
        const store = createSpendStore(knex);
        // Every mail of the plugin: what the provider says of a failure holds no address.
        const mails = quietNotifications(deps.gcpCore.notifications);

        const read = readSpendProtectionConfig(
          deps.config.getOptional(GCP_SPEND_PROTECTION_CONFIG_ROOT),
        );
        if (read.configured) {
          const fatal = read.issues.filter(i => i.fatal);
          if (fatal.length > 0) {
            // A malformed switch must not fall back to a default (fail open): refuse to start, name the keys only.
            throw new Error(
              `Invalid configuration, the plugin does not start: ${fatal
                .map(i => `${i.path} ${i.message}`)
                .join('; ')}`,
            );
          }
          if (read.config.budgets.problems.length) {
            logger.error(
              `NO BUDGET IS WRITTEN until the configuration is corrected: ${read.config.budgets.problems.join(
                '; ',
              )}`,
            );
          }
          for (const issue of read.issues) {
            logger.warn(
              `Invalid ${GCP_SPEND_PROTECTION_CONFIG_ROOT}.${issue.path}: ${issue.message}; the default applies`,
            );
          }
        } else {
          logger.info(
            `No ${GCP_SPEND_PROTECTION_CONFIG_ROOT} configuration: read-only defaults, no job, no Pub/Sub endpoint`,
          );
        }
        const config = read.configured ? read.config : undefined;
        if (config) assertBudgetWritersAreReal(config, deps.gcpCore.settings);
        // Where a hard cap waits for the merge of the budget file (#96), whoever enforces reads the cap in force.
        const capGate = createCapGateStore(knex);
        const capsWaitForMerge =
          config?.mutationMode === 'gitops' && !!config.gitops.writeHardCap;
        const capShadowMode =
          config?.mode !== 'active' || deps.gcpCore.settings.shadowMode;
        // Shadow mode enforces and proposes nothing: its dry runs tell the saved cap. With the wait off, only a cap
        // refused in Git is still held, until the next save.
        const capStore = capShadowMode ? store : withCapInForce(store, capGate);
        const outbox = createOutboxStore(knex);
        const contacts = createContactsStore(knex);
        const audit = createDatabaseAuditLog({ knex, table: AUDIT_TABLE });
        if (config && !capsWaitForMerge) {
          await releaseCaps({ knex, audit, logger, now: () => new Date() });
        }

        deps.permissionsRegistry.addPermissions(gcpSpendPermissions);

        const identity = createUserIdentityResolver({
          userInfo: deps.userInfo,
          catalog: deps.catalog,
          auth: deps.auth,
          logger,
        });
        const access: RequestAccess = {
          async identify(req) {
            const credentials = await httpAuth.credentials(req, {
              allow: ['user'],
            });
            const who = await identity.resolve(credentials);
            return { email: who.email, groups: who.userGroups };
          },
          async actor(req) {
            const credentials = await httpAuth.credentials(req, {
              allow: ['user'],
            });
            try {
              return { email: (await identity.resolve(credentials)).email };
            } catch (e) {
              logger.warn(`identity not resolved: ${errorSummary(e)}`);
              return { email: credentials.principal.userEntityRef };
            }
          },
          async isAllowed(req, permission) {
            const credentials = await httpAuth.credentials(req, {
              allow: ['user'],
            });
            const [decision] = await permissions.authorize([{ permission }], {
              credentials,
            });
            return decision.result === AuthorizeResult.ALLOW;
          },
        };

        // gcp-core copies its whole inventory at each read: a request of the API reads it once, whatever asks and however
        // many projects it lists. Outside a request (the jobs), each call reads.
        const requestReads = new AsyncLocalStorage<{
          inventory?: ReturnType<typeof deps.gcpCore.inventory.listProjects>;
        }>();
        const readInventory = () => {
          const request = requestReads.getStore();
          if (!request) return deps.gcpCore.inventory.listProjects();
          request.inventory ??= deps.gcpCore.inventory.listProjects();
          return request.inventory;
        };

        // Project number and billing account from gcp-core's inventory: undefined when it does not list the project,
        // a throw when it cannot be asked (never read as "no number").
        const lookupProject = async (projectId: string) => {
          try {
            return (await readInventory()).find(p => p.projectId === projectId);
          } catch (e) {
            logger.warn(
              `gcp-core inventory unavailable; no project number or billing account for ${projectId} from it`,
            );
            throw e;
          }
        };

        // Entries of `budgets` whose project has no saved threshold: a typo, or a project not saved yet.
        const unmatchedBudgetEntries = async () => {
          if (!config || config.mutationMode !== 'api') return [];
          const { adopt, allowSecond } = config.budgets;
          const ids = [
            ...new Set([
              ...adopt.map(a => a.projectId),
              ...(Array.isArray(allowSecond) ? allowSecond : []),
            ]),
          ];
          if (!ids.length) return [];
          const saved = new Set(
            (await store.listPolicies(ids)).map(p => p.projectId),
          );
          return ids.filter(id => !saved.has(id));
        };
        const budgetProblems = config?.budgets.problems ?? [];
        if (config) {
          // The configuration may have changed: what failed or was listed is looked at again now, and the projects
          // it names are synced even when nothing was saved since.
          await outbox.wakeBudgetSyncs(new Date());
          // `api` only: in `gitops`, queuing would propose again a change request somebody closed.
          const named =
            config.mutationMode === 'api'
              ? config.budgets.adopt.map(a => a.projectId)
              : [];
          for (const policy of named.length
            ? await store.listPolicies(named)
            : []) {
            await outbox.queueBudgetSync(policy.projectId, new Date());
          }
          if (config.mutationMode === 'gitops' && !config.gitops.writeHardCap) {
            const capped = (await store.listPolicies()).filter(
              p => p.capMode === 'HARD',
            ).length;
            if (capped) {
              logger.info(
                `${capped} project(s) have a hard cap; the budget files do not carry it (${GCP_SPEND_PROTECTION_CONFIG_ROOT}.gitops.writeHardCap is off; see HOW_TO_INTEGRATE.md before turning it on).`,
              );
            }
          }
          const unmatched = await unmatchedBudgetEntries();
          if (unmatched.length) {
            logger.warn(
              `${GCP_SPEND_PROTECTION_CONFIG_ROOT}.budgets names project(s) with no saved threshold, nothing applies to them: ${unmatched.join(
                ', ',
              )}`,
            );
          }
        }

        const channels =
          deps.gcpCore.settings.clientsMode === 'google'
            ? createGoogleNotificationChannelsClient({
                http: deps.gcpCore.http,
              })
            : createSimulatedNotificationChannelsClient();

        // One Budgets API client for the budget-sync job and the push endpoint's gitops read-back.
        const budgets =
          deps.gcpCore.settings.clientsMode === 'google'
            ? createGoogleBudgetsClient({ http: deps.gcpCore.http })
            : createSimulatedBudgetsClient();
        // Not awaited: it reads Google, and the backend starts without it.
        const toAdopt: Promise<BudgetToAdopt[]> =
          config?.mutationMode === 'api'
            ? (async () => {
                const found = await findBudgetsToAdopt({
                  store,
                  budgets,
                  config,
                  installation: installationOf(
                    await createChannelStore(knex).installationSecret(),
                    deps.config.getOptionalString('backend.baseUrl') ?? '',
                  ).label,
                  lookupProject,
                });
                if (found.length) {
                  logger.warn(
                    `Recorded budgets with no proof that this installation created them are not written until named, and no second budget is made (budgets.allowSecond asks for one). Add to ${GCP_SPEND_PROTECTION_CONFIG_ROOT}.budgets.adopt:\n${adoptLines(
                      found,
                    )}`,
                  );
                }
                return found;
              })().catch(e => {
                logger.warn(
                  `Recorded budgets to name in budgets.adopt not listed: ${errorSummary(
                    e,
                  )}`,
                );
                return [];
              })
            : Promise.resolve([]);
        const webhook = createWebhookProvider(
          config?.enforcement.webhook ?? {},
        );
        // An empty inventory is one that could not be read: no project is "gone" for it.
        const listInventory = async () => {
          const found = await readInventory();
          if (!found.length) throw new Error('the inventory lists no project');
          return found;
        };
        const installationLabel = async () =>
          installationOf(
            await createChannelStore(knex).installationSecret(),
            deps.config.getOptionalString('backend.baseUrl') ?? '',
          ).label;
        // Spend cap budgets: a simulated API with simulated clients, never the threshold budgets' twin.
        const spendCapBudgets = createGoogleBudgetsClient({
          http:
            deps.gcpCore.settings.clientsMode === 'google'
              ? deps.gcpCore.http
              : createSimulatedSpendCapApi().http,
        });
        const nativeRecords = createNativeCapStore(knex);
        const workloadClients = createWorkloadClients(
          deps.gcpCore.settings.clientsMode === 'google'
            ? deps.gcpCore.http
            : createSimulatedWorkloadApi().http,
        );
        const providers = createProviderRegistry([
          createDryRunProvider(logger),
          webhook,
          createNativeSpendCapProvider({
            budgets: spendCapBudgets,
            records: nativeRecords,
            capAmount: async projectId => {
              const policy = await capStore.getPolicy(projectId);
              const amount = policy ? capAmountOf(policy) : null;
              return amount === null
                ? null
                : armedAmount(amount, policy!.currency);
            },
            installation: installationLabel,
            account: async projectId =>
              (await listInventory()).find(p => p.projectId === projectId)
                ?.billingAccountId ?? config?.billingAccountId,
            now: () => new Date(),
          }),
          // No `problem`: a configuration that stops nothing must still lift what was stopped.
          createWorkloadStopProvider({
            clients: workloadClients,
            records: createWorkloadStopStore(knex),
            config: () => config?.enforcement.reversibleWorkloadStop,
            lookup: async projectId =>
              (await readInventory()).find(p => p.projectId === projectId),
            logger,
            now: () => new Date(),
          }),
          ...added,
        ]);
        const chosen = config?.enforcement.defaultProvider;
        if (config && chosen?.startsWith('custom-') && !providers.has(chosen)) {
          // A typo must not leave hard caps silently unenforced; it does not stop the backend either.
          config.enforcement.problems = [
            ...(config.enforcement.problems ?? []),
            `${GCP_SPEND_PROTECTION_CONFIG_ROOT}.enforcement.defaultProvider`,
          ];
        }
        if (config?.enforcement.problems) {
          logger.error(
            `No new hard cap until the configuration is corrected: ${config.enforcement.problems.join(
              ', ',
            )}`,
          );
        }
        if (
          webhook.problem &&
          (chosen === 'webhook' || config?.enforcement.webhook?.url)
        ) {
          logger.error(
            `The webhook enforcement provider is not available: ${webhook.problem}`,
          );
        }
        const caps = createCapStore(knex);
        const simulatedSpend = deps.gcpCore.settings.clientsMode !== 'google';
        if (chosen === 'gcp-native-spend-cap' && nativeProblem(config)) {
          logger.warn(
            `The gcp-native-spend-cap enforcement provider is not available: ${nativeProblem(
              config,
            )}`,
          );
        }
        if (
          chosen === 'reversible-workload-stop' &&
          workloadStopProblem(config)
        ) {
          logger.warn(
            `The reversible-workload-stop enforcement provider is not available: ${workloadStopProblem(
              config,
            )}`,
          );
        }
        const native: NativeDeps = {
          budgets: spendCapBudgets,
          records: nativeRecords,
          caps,
          store: capStore,
          config,
          shadowMode: capShadowMode,
          lookup: async (projectId): Promise<InventoryProject | undefined> =>
            (await listInventory()).find(p => p.projectId === projectId),
          installation: installationLabel,
          audit,
          notifications: mails,
          recipients: config?.notifications.finopsRecipients ?? [],
          logger,
          now: () => new Date(),
        };
        /** What a cap mail says when a newer setting waits for its merge. */
        const waitingCap = async (projectId: string) => {
          const row = await capGate.get(projectId);
          if (!row?.inForce) return undefined;
          const policy = await store.getPolicy(projectId);
          const refused = refusedRequest(row.requests, capSettingOf(policy));
          if (refused) {
            return `A newer cap setting of this project is not applied: ${refused.ref.url} was closed without a merge.`;
          }
          const open = row.requests.filter(r => r.state === 'open').pop();
          return `A newer cap setting of this project waits for the merge of ${
            open?.ref.url ?? 'a change request not opened yet'
          }.`;
        };
        // gcp-core copies its whole inventory at each read: one request, or one run of the job, reads it once.
        const readProjects = () => {
          let snapshot: Promise<Map<string, InventoryProject>> | undefined;
          return async (projectId: string) => {
            snapshot ??= listInventory().then(
              found => new Map(found.map(p => [p.projectId, p])),
            );
            return (await snapshot).get(projectId);
          };
        };
        const enforcement = {
          ...createEnforcementView({
            readProjects,
            nativeRecords,
            logger,
            store: capStore,
            capGate,
            caps,
            config,
            providers,
            shadowMode: capShadowMode,
            simulatedSpend,
            now: () => new Date(),
          }),
          preview: async (projectId: string) => {
            const stop = config?.enforcement.reversibleWorkloadStop;
            if (
              config?.enforcement.defaultProvider !==
                'reversible-workload-stop' ||
              !stop ||
              workloadStopProblem(config)
            ) {
              return null;
            }
            const project = (await listInventory()).find(
              p => p.projectId === projectId,
            );
            return providerScope(stop, project).scope === 'in'
              ? previewWorkloads(workloadClients, stop, projectId)
              : null;
          },
          restoreAmount: async (projectId: string, actor: string) => {
            await audit.append({
              actor,
              action: 'cap.native.restore',
              target: projectId,
              dryRun: capShadowMode,
              details: {},
            });
            return restoreSpendCaps(
              { knex, store: capStore, native },
              projectId,
              capAmountOf,
            );
          },
          lift: (options: {
            projectId: string;
            actor: string;
            release?: boolean;
          }) =>
            liftProjectCap(
              {
                knex,
                store: capStore,
                caps,
                providers,
                shadowMode: capShadowMode,
                audit,
                logger,
                now: () => new Date(),
                notifications: mails,
                recipients: config?.notifications.finopsRecipients ?? [],
                observe: async projectId =>
                  (
                    await reconcileProject(native, projectId, {
                      capAmount: capAmountOf,
                      observe: true,
                    })
                  ).reason !== 'read_failed',
              },
              options,
            ),
        };
        const channelProject = config && contactsProject(config);
        // Not awaited: it reads Google, and the backend starts without it.
        if (
          config &&
          Object.values(config.environments).some(
            e => e.allowedCapModes !== 'soft_only',
          )
        ) {
          void deps.gcpCore.inventory
            .listProjects()
            .then(projects => {
              if (projects.length && !projects.some(p => p.environment)) {
                logger.warn(
                  "No project of gcp-core's inventory has an environment: no hard cap can be applied (gcpCore.inventory.environmentLabel)",
                );
              }
            })
            .catch(e =>
              logger.warn(
                `gcp-core inventory not read at start: ${errorSummary(e)}`,
              ),
            );
        }
        // `gitops` (#99): the plugin creates no channel. Publishing addresses in Git is asked for by its own key:
        // accepted domains set for another reason do not switch it on.
        const gitContacts =
          config?.mutationMode === 'gitops' &&
          config.alerts.contacts?.allowedDomains.length
            ? config.alerts.contacts
            : undefined;
        const gitopsContactDomains = gitContacts?.writeToGit
          ? gitContacts.allowedDomains
          : undefined;
        if (gitContacts && !gitContacts.writeToGit) {
          logger.info(
            `Alert contacts are not offered in mutationMode gitops: ${GCP_SPEND_PROTECTION_CONFIG_ROOT}.alerts.contacts.writeToGit is off. Set it to let owners type addresses, which are then written to the Git repository of the budget files (HOW_TO_INTEGRATE.md).`,
          );
        }
        const router = Router();
        router.get('/v1/health', (_req, res) => {
          // Key paths only: the route is not authenticated.
          res.json(
            budgetProblems.length
              ? { status: 'degraded', errors: budgetProblems }
              : { status: 'ok' },
          );
        });
        router.use(
          createProjectsRouter({
            perRequest: (_req, _res, next) => requestReads.run({}, next),
            logger,
            now: () => new Date(),
            currency: config?.currency,
            pacing: config?.pacing ?? DEFAULT_PACING_CONFIG,
            access,
            projects: deps.gcpCore.projects,
            store,
            outbox,
            settings: {
              shadowMode:
                config?.mode !== 'active' || deps.gcpCore.settings.shadowMode,
              mutationMode: config?.mutationMode ?? 'api',
              capAppliesOn: capsWaitForMerge ? 'merge' : 'save',
              enforcementProvider:
                config?.enforcement.defaultProvider ?? 'dry-run',
            },
            environments: config?.environments ?? {},
            enforcement,
            budgetProblems,
            unmatchedBudgetEntries,
            budgetsToAdopt: () => toAdopt,
            writes: createTransactionalWrites(knex),
            contacts: channelProject
              ? {
                  allowedDomains: config!.alerts.contacts!.allowedDomains,
                  store: contacts,
                  channelProject,
                  listChannels: () => channels.listEmail(channelProject, 'UX'),
                }
              : gitopsContactDomains && {
                  allowedDomains: gitopsContactDomains,
                  store: contacts,
                  gitops: true,
                  channelProject: '',
                  listChannels: async () => [],
                },
          }),
        );

        const decisions = createRequestDecisions(knex);
        const capAppliesOn: 'merge' | 'save' = capsWaitForMerge
          ? 'merge'
          : 'save';
        const decisionMails = () =>
          sendDecisionMails({
            store,
            capGate,
            capAppliesOn,
            shadow: config?.mode !== 'active',
            decisions,
            notifications: mails,
            logger,
            now: () => new Date(),
          });
        const exceptionSettings = {
          capReturnReminderDays: config?.exceptions.capReturnReminderDays ?? 3,
          maxDays: config?.exceptions.maxDays ?? 366,
          finopsRecipients: config?.notifications.finopsRecipients ?? [],
          shadow: config?.mode !== 'active',
        };
        router.use(
          createExceptionsRouter({
            logger,
            now: () => new Date(),
            currency: config?.currency,
            access,
            store,
            environments: config?.environments ?? {},
            decisions,
            capGate,
            caps: createCapStore(knex),
            readProjects,
            settings: exceptionSettings,
            capAppliesOn,
            writes: createTransactionalWrites(knex),
            tell: decisionMails,
          }),
        );

        const pubsub = config?.pubsub;
        if (pubsub?.enabled) {
          if (pubsub.expectedAudience && pubsub.expectedServiceAccount) {
            router.use(
              createPushRouter({
                logger,
                now: () => new Date(),
                store,
                mutationMode: config?.mutationMode ?? 'api',
                billingAccountId: config?.billingAccountId,
                budgets: pubsub.verifyBudget === false ? null : budgets,
                lookupProject,
                verify: createOidcVerifier({
                  audience: pubsub.expectedAudience,
                  serviceAccountEmail: pubsub.expectedServiceAccount,
                }),
              }),
            );
            // Pub/Sub carries a Google-signed OIDC token, not a Backstage one; the router verifies it itself.
            httpRouter.addAuthPolicy({
              path: '/v1/pubsub/budget',
              allow: 'unauthenticated',
            });
          } else {
            logger.error(
              `${GCP_SPEND_PROTECTION_CONFIG_ROOT}.pubsub is enabled without expectedAudience and expectedServiceAccount: the budget push endpoint stays closed`,
            );
          }
        }

        if (config) {
          // Alerts resolve on their own schedule, with or without the billing export (Pub/Sub BUDGET alerts).
          await deps.scheduler.scheduleTask({
            id: ALERT_RESOLVE_JOB,
            frequency: { minutes: 30 },
            timeout: { minutes: 5 },
            fn: createLockedTask({
              knex,
              lockKey: `${GCP_SPEND_PROTECTION_PLUGIN_ID}:${ALERT_RESOLVE_JOB}`,
              logger,
              run: () =>
                runAlertResolution({
                  store,
                  quietHours: config.alerts.quietHoursToResolve,
                  logger,
                  now: () => new Date(),
                }),
              describe: r => r.status,
            }),
          });
        }

        if (config) {
          const gcpCore = deps.gcpCore;
          if (
            config.mutationMode === 'gitops' &&
            config.mode !== 'active' &&
            !gcpCore.settings.shadowMode
          ) {
            logger.info(
              `budget-sync runs in shadow mode with gcpCore.shadowMode off: nothing is sent to the GitOps provider, so neither the token nor the budget file is tested: set gcpCore.shadowMode: true to test them`,
            );
          }
          await deps.scheduler.scheduleTask({
            id: BUDGET_SYNC_JOB,
            frequency: { cron: config.budgetSync.scheduleCron },
            timeout: { minutes: 10 },
            fn: createLockedTask({
              knex,
              lockKey: `${GCP_SPEND_PROTECTION_PLUGIN_ID}:${BUDGET_SYNC_JOB}`,
              logger,
              run: () =>
                runBudgetSync({
                  store,
                  outbox,
                  budgets,
                  contacts,
                  channels,
                  channelRecords: createChannelStore(knex),
                  installationUrl:
                    deps.config.getOptionalString('backend.baseUrl') ?? '',
                  gitops: gcpCore.gitops,
                  audit,
                  config,
                  coreShadowMode: gcpCore.settings.shadowMode,
                  capMerge:
                    capsWaitForMerge && config.gitops.repository
                      ? createCapMerge({
                          knex,
                          readFile: projectId =>
                            gcpCore.gitops.readFile(
                              config.gitops.repository!,
                              budgetPath(config.gitops.pathTemplate, projectId),
                              config.gitops.baseBranch,
                            ),
                          stateOf: ref =>
                            gcpCore.gitops.getChangeRequestState(ref),
                          audit,
                          notifications: mails,
                          recipients: config.notifications.finopsRecipients,
                          logger,
                          now: () => new Date(),
                        })
                      : undefined,
                  simulatedClients: gcpCore.settings.clientsMode !== 'google',
                  lookupProject,
                  fileCap: (policy, project) =>
                    config.gitops.writeHardCap
                      ? budgetFileCap(
                          {
                            config,
                            providers,
                            simulated: simulatedSpend,
                          },
                          policy,
                          project,
                        )
                      : undefined,
                  notifications: mails,
                  logger,
                  now: () => new Date(),
                }),
              describe: r => r.status,
            }),
          });
          const baseUrl = deps.config.getOptionalString('app.baseUrl');
          await deps.scheduler.scheduleTask({
            id: SPEND_NOTIFY_JOB,
            frequency: { minutes: 5 },
            timeout: { minutes: 5 },
            fn: createLockedTask({
              knex,
              lockKey: `${GCP_SPEND_PROTECTION_PLUGIN_ID}:${SPEND_NOTIFY_JOB}`,
              logger,
              run: async () => {
                const expiry = {
                  store,
                  decisions,
                  writes: createTransactionalWrites(knex),
                  environments: config.environments,
                  capAppliesOn,
                  settings: exceptionSettings,
                  notifications: mails,
                  logger,
                  now: () => new Date(),
                };
                await expireApprovals(expiry);
                await remindReturningCaps(expiry);
                await decisionMails();
                return runRequestNotifications({
                  store,
                  outbox,
                  notifications: mails,
                  itsm: gcpCore.itsm,
                  writes: createTransactionalWrites(knex),
                  settings: config.notifications,
                  link: baseUrl?.startsWith('https://')
                    ? `${baseUrl.replace(/\/$/, '')}/gcp-spend`
                    : undefined,
                  logger,
                  now: () => new Date(),
                });
              },
              describe: r => r.status,
            }),
          });
        }

        // With any configuration: the job also asks again the lifts whose outcome is not known.
        if (config) {
          // Lifts under way at a provider (a long shutdown, a start not visible yet) are followed every minute.
          await deps.scheduler.scheduleTask({
            id: FOLLOW_LIFTS_JOB,
            // A cron, so nothing runs at start.
            frequency: { cron: '* * * * *' },
            timeout: { minutes: 5 },
            // No lock of its own: each lift takes its project's, and with nothing under way it only reads the caps.
            fn: async () => {
              try {
                await followLifts({
                  knex,
                  store: capStore,
                  waiting: waitingCap,
                  caps,
                  bigQuery: deps.gcpCore.clients.bigQuery,
                  config,
                  providers,
                  shadowMode: capShadowMode,
                  simulatedSpend,
                  audit,
                  environmentOf: async () => undefined,
                  notifications: mails,
                  recipients: config.notifications.finopsRecipients,
                  logger,
                  now: () => new Date(),
                });
              } catch (e) {
                logger.error(`${FOLLOW_LIFTS_JOB}: ${errorSummary(e)}`);
              }
            },
          });
          const enforceAt = (cron: string) => ({
            id: ENFORCE_JOB,
            frequency: { cron },
            timeout: { minutes: 30 },
            fn: createLockedTask({
              knex,
              lockKey: `${GCP_SPEND_PROTECTION_PLUGIN_ID}:${ENFORCE_JOB}`,
              logger,
              run: () =>
                runEnforcement({
                  knex,
                  store: capStore,
                  waiting: waitingCap,
                  caps,
                  bigQuery: deps.gcpCore.clients.bigQuery,
                  config,
                  providers,
                  shadowMode: capShadowMode,
                  simulatedSpend,
                  audit,
                  // One inventory read for the whole run, both kinds of caps.
                  ...(() => {
                    const readProject = readProjects();
                    return {
                      environmentOf: async (projectId: string) =>
                        (await readProject(projectId))?.environment,
                      native: { ...native, lookup: readProject },
                    };
                  })(),
                  notifications: mails,
                  recipients: config.notifications.finopsRecipients,
                  logger,
                  now: () => new Date(),
                }),
              describe: r => r.status,
            }),
          });
          const cron = config.enforcement.scheduleCron;
          try {
            await deps.scheduler.scheduleTask(
              enforceAt(cron ?? DEFAULT_ENFORCE_CRON),
            );
          } catch (e) {
            if (!cron) throw e;
            // An unreadable cron must not stop the backend: the job runs as by default, and caps nothing new.
            config.enforcement.problems = [
              ...(config.enforcement.problems ?? []),
              `${GCP_SPEND_PROTECTION_CONFIG_ROOT}.enforcement.scheduleCron`,
            ];
            logger.error(
              `No new hard cap: ${GCP_SPEND_PROTECTION_CONFIG_ROOT}.enforcement.scheduleCron is not a schedule`,
            );
            await deps.scheduler.scheduleTask(enforceAt(DEFAULT_ENFORCE_CRON));
          }
        }

        if (config?.billingExport.enabled) {
          await deps.scheduler.scheduleTask({
            id: SPEND_SCAN_JOB,
            frequency: { cron: config.billingExport.scanScheduleCron },
            timeout: { minutes: 30 },
            fn: createLockedTask({
              knex,
              lockKey: `${GCP_SPEND_PROTECTION_PLUGIN_ID}:${SPEND_SCAN_JOB}`,
              logger,
              run: () =>
                runSpendScan({
                  store,
                  bigQuery: deps.gcpCore.clients.bigQuery,
                  config,
                  logger,
                  now: () => new Date(),
                }),
              describe: r => r.status,
            }),
          });
        }

        httpRouter.use(router);
        httpRouter.addAuthPolicy({
          path: '/v1/health',
          allow: 'unauthenticated',
        });
      },
    });
  },
});
