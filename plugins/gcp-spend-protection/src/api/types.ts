/**
 * Shapes of the `/api/gcp-spend-protection/v1` responses the self-service page uses (backend `projectsRouter.ts`).
 * @public
 */
export type PacingIndicator = 'ON_TRACK' | 'AHEAD' | 'WARNING' | 'CRITICAL';

/** @public */
export type AlertLevel = 'CRITICAL' | 'WARNING' | 'INFO';

/** @public */
export type ChannelState =
  | 'ACTIVE'
  | 'VERIFIED'
  | 'UNVERIFIED'
  | 'DISABLED'
  | 'MISSING'
  | 'NOT_ACCEPTED';

/** @public */
export interface ProjectSpend {
  /**
   * In shadow mode only: the first live runs would stop the project (`stops_once_merged`: once its cap is merged), or
   * it cannot be known (`whenLiveReason`). Absent where nothing would be stopped.
   */
  whenLive?: 'stops' | 'stops_once_merged' | 'unknown';
  whenLiveReason?: string;
  projectId: string;
  displayName: string;
  environment: string | null;
  accessLevel: 'read' | 'configure' | 'admin';
  policy: {
    monthlyThreshold: number;
    currency: string | null;
    capMode: 'SOFT' | 'HARD';
    pacingEnabled: boolean;
    isCapped: boolean;
  } | null;
  monthToDateNetCost: number;
  pacing: {
    indicator: PacingIndicator | string;
    alert: boolean;
    spendRatio: number;
    elapsedRatio: number;
  } | null;
  openAlerts: number;
  alertLevel: AlertLevel | null;
  effectiveThreshold: number | null;
  thresholdIsDefault: boolean;
  hardCapMarginPct: number | null;
  /** Hard cap policies only; absent from an older backend, read as not enforced. */
  hardCap?: HardCapStatus;
  /** A saved cap that is not the one in force, or a budget file that differs (#96). */
  capChange?: {
    state: 'waiting' | 'refused' | 'differs' | 'open_request';
    changeRequestUrl?: string;
    /** An open request that carries something else than saved, and what its merge would do. */
    openRequest?: {
      url: string;
      carries: { capMode: 'SOFT' | 'HARD'; capAmount: number | null };
      onMerge: 'applies' | 'nothing';
    };
    detail?: string;
    inForce: { capMode: 'SOFT' | 'HARD'; capAmount: number | null };
  };
  /** While a cap holds: whether the caller may lift it. */
  lift?: { allowed: boolean; finopsOnly?: boolean };
  /** The cap in force, else this month's latest. */
  cap?: {
    status:
      | 'applying'
      | 'enforced'
      | 'unknown'
      | 'failed'
      | 'dry_run'
      | 'lifted'
      | 'lift_unconfirmed';
    /** Google spend caps: the services Google paused. */
    pausedServices?: string[];
    /** While a lift is not confirmed: what it asks of a person. */
    note?: string;
    /** Workload stop: resources left running. */
    keptRunning?: number;
    /** The provider that capped, whatever is configured today. */
    provider?: string;
    /** Of a lifted cap: what the provider said came back or stays off. */
    outcome?: string;
    /** Lifted by a release: recorded as restored by hand, the provider was not called. */
    released?: boolean;
    /** Google spend caps: services with a cap still armed, not paused. */
    armedServices?: string[];
  } | null;
  /** Google's budget holds another amount than the saved one, changed outside Backstage. */
  budgetDifference?: {
    google: string;
    backstage: number;
    currency: string | null;
  };
  /** Why a hard cap saved now would never be applied. */
  /** Google spend caps not wanted anymore and not proven disarmed, by service name. */
  armedAtGoogle?: string[];
  /** Spend caps changed by hand in Google; `googleAmount` null when removed. */
  changedInGoogle?: Array<{
    service: string;
    amount: number;
    googleAmount: number | null;
  }>;
  /** The billing export is not read: an immediate pause cannot be told. */
  grossUnchecked?: boolean;
  /** Month-to-date gross cost of the services a spend cap would cover. */
  serviceGross?: Array<{ service: string; gross: number }>;
  hardCapBlocker?:
    | 'environment_unknown'
    | 'environment_changed'
    | 'not_allowed'
    | 'excluded';
  dailySpend: Array<{ date: string; netCost: number }>;
  topServices: Array<{
    serviceId: string;
    description: string | null;
    netCost: number;
  }>;
  budgetSync: {
    status: string;
    lastError: string | null;
    changeRequestUrl: string | null;
  } | null;
  /** Present when the caller may configure the project and contacts are offered. */
  alertContacts?: Array<{
    email: string;
    state: ChannelState | null;
  }>;
  /** With `alertContacts`: the existing channels referred to, by name; never their address. */
  alertChannels?: Array<{ name: string; state: ChannelState | null }>;
  /** With `alertContacts`: what FinOps asked, and whether the budget has its default recipients disabled now. */
  disableDefaultRecipients?: boolean;
  /** `gitops`: addresses kept from `api` mode that saving contacts would replace. */
  apiModeContacts?: number;
  defaultRecipientsDisabled?: boolean;
  pendingRequest: {
    id: number;
    requestedThreshold: number;
    requestedCapMode: string;
    requesterEmail: string;
    createdAt: string;
  } | null;
}

/** @public */
export interface EnvironmentSettings {
  defaultThreshold?: number;
  minSelfServiceThreshold: number;
  maxSelfServiceThreshold: number;
  allowedCapModes: 'soft_only' | 'soft_or_hard' | 'hard_admin_only';
  defaultHardCapMarginPct: number;
  maxHardCapMarginPct: number;
}

/** @public */
export interface HardCapStatus {
  enforced: boolean;
  /** Why not (`HardCapGap` of the common package). */
  reason?: string;
}

/** @public */
export interface SpendSettings {
  shadowMode: boolean;
  mutationMode: 'api' | 'gitops';
  /** `merge`: a saved hard cap waits for the merge of its change request; absent: applies when saved. */
  capAppliesOn?: 'save' | 'merge';
  currency: string | null;
  enforcementProvider: string;
  /** Whether a hard cap is enforced on this installation; absent from an older backend, read as not. */
  hardCapEnforcement?: HardCapStatus;
  /** Keys of `enforcement` that are wrong: no new cap meanwhile. */
  enforcementProblems?: string[];
  /** Why the `budgets` configuration cannot be read: no budget is written until it is corrected. */
  budgetProblems?: string[];
  /** FinOps only: projects the `budgets` configuration names and that have no saved threshold. */
  budgetUnmatched?: string[];
  /** FinOps only: recorded budgets that are written only once `budgets.adopt` names them. */
  budgetsToAdopt?: { projectId: string; budget: string }[];
  /** The caller holds `gcp.spend.admin.manage` (FinOps); absent from an older backend, read as false. */
  canManage?: boolean;
  /** Absent from an older backend: no contacts. */
  alertContacts?: {
    enabled: boolean;
    allowedDomains: string[];
    max: number;
  };
  environments: Record<string, EnvironmentSettings>;
}

/** @public */
export interface PolicyChange {
  monthlyThreshold: number;
  capMode: 'SOFT' | 'HARD';
  hardCapMarginPct?: number;
  hardCapConfirmed?: boolean;
  justification?: string;
  pacingEnabled?: boolean;
  /** Omitted: unchanged; empty: no contact. */
  alertContacts?: string[];
  /** Names of existing channels; omitted: unchanged; empty: none. */
  alertChannels?: string[];
  /** FinOps only. Omitted: unchanged. */
  disableDefaultRecipients?: boolean;
}

/** @public */
export type PolicyChangeResult =
  | { outcome: 'applied'; budgetSync?: string }
  | { outcome: 'exception_requested'; requestId: number; ceiling: number };

/** @public */
export interface MyRequest {
  id: number;
  projectId: string;
  requestedThreshold: number;
  requestedCapMode: string;
  requestedMarginPct: number | null;
  justification: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SETTLED';
  decisionReason: string | null;
  /** The requester took the decision themself. Absent from an older backend. */
  ownDecision?: boolean;
  createdAt: string;
  decidedAt: string | null;
}

/** What a workload stop would do to a project now. @public */
export interface CapPreview {
  wouldStop: number;
  /** Count by reason, the temporary public address first. */
  wouldStayUp: Array<{ reason: string; count: number }>;
  /** Not everything could be listed. */
  partial: boolean;
}

/** An exception request waiting for FinOps. @public */
export interface ExceptionRequest {
  id: number;
  /** Sent back with the decision: the request as it was read. */
  version: string;
  projectId: string;
  requesterEmail: string;
  requestedThreshold: number;
  requestedCapMode: 'SOFT' | 'HARD';
  requestedMarginPct: number | null;
  justification: string;
  createdAt: string;
  /** The environment that rules the request. */
  environment: string | null;
  /** False: the inventory could not be read; approving may be refused. */
  environmentKnown: boolean;
  /** Month-to-date net cost. */
  spendToDate: number;
  currentThreshold: number | null;
  currentCapMode: 'SOFT' | 'HARD' | null;
  /** The amount at which the saved hard cap stops the project; null: none. */
  currentStopsAt: number | null;
  /**
   * The dated exceptions that run, in the order they were given, and what applied before the first of them (null: no
   * policy). `hardCapReturns` of the common package reads them.
   */
  exceptions: {
    base: {
      monthlyThreshold: number;
      capMode: 'SOFT' | 'HARD';
      hardCapMarginPct: number | null;
    } | null;
    running: Array<{
      expiresOn: string;
      monthlyThreshold: number;
      capMode: 'SOFT' | 'HARD';
      hardCapMarginPct: number | null;
    }>;
  };
  /** The furthest last day an approval can be given. */
  lastDayMax: string;
  ceiling: number | null;
  currency: string | null;
  /** The caller asked for it: their decision is recorded as their own. */
  ownRequest: boolean;
  /** The policy in force already gives what is asked: it can be closed as already settled. */
  givenByPolicy: boolean;
  /** A cap that stops the project now, or may; a saved policy does not undo it. */
  stoppedBy: 'stopping' | 'stopped' | 'unknown' | 'lift_unconfirmed' | null;
  /** The policy was saved after the request. */
  changedSince: boolean;
  /** The ITSM ticket of the request, when one was opened. */
  ticketKey?: string | null;
  ticketUrl?: string | null;
}

/** @public */
export interface ExceptionApproval {
  version: string;
  monthlyThreshold?: number;
  /** `YYYY-MM-DD`, the last day it holds. */
  expiresOn?: string;
  overChange?: boolean;
}
