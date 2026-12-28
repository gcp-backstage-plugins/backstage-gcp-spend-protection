export interface Config {
  /** gcp-spend-protection plugin (docs: templates/app-config.example.yaml). */
  gcpSpendProtection?: {
    /** shadow (default: every external write is logged and audited as shadow_skip) or active. */
    mode?: 'shadow' | 'active';
    /** api: Cloud Billing Budgets API directly; gitops: a merge/pull request through gcp-core. */
    mutationMode?: 'api' | 'gitops';
    /** ISO 4217 currency of the billing account (amounts are never converted). */
    currency?: string;
    /** Cloud Billing account id, read from an environment variable in the adopter's config. */
    billingAccountId?: string;
    pubsub?: {
      enabled?: boolean;
      /** Audience configured on the push subscription (OIDC token `aud`). */
      expectedAudience?: string;
      /** Service account e-mail configured on the push subscription (OIDC token `email`). */
      expectedServiceAccount?: string;
      /** Topic the Cloud Billing budgets publish to: `projects/<project>/topics/<topic>`. */
      topic?: string;
      /**
       * mutationMode gitops: read a budget back from the Budgets API (`billing.budgets.list` on the billing account)
       * before tying it to a project by its display name. false trusts every publisher on the topic. Default true.
       */
      verifyBudget?: boolean;
    };
    budgets?: {
      /**
       * mutationMode api: existing Cloud Billing budgets the plugin takes over, one per project. It never takes over a
       * budget by its name; it writes only the amount of these (and a topic when they have none, and the alert contacts).
       */
      adopt?: {
        projectId: string;
        /** `billingAccounts/<id>/budgets/<id>`. */
        budget: string;
      }[];
      /**
       * A project with a budget that may be the plugin's own (recorded without proof that this installation created it,
       * or carrying the plugin's name or one of its channels) gets no second one unless it is named here (or `true`:
       * every project). Next to a budget with nothing of the plugin, the plugin makes its own anyway. An unknown key or a bad value in `budgets` stops every budget write.
       */
      allowSecond?: boolean | string[];
    };
    budgetSync?: {
      /** Cron of the budget-sync job. Default every 10 minutes. */
      scheduleCron?: string;
    };
    gitops?: {
      /** Repository of the budget files, as gcp-core GitOps names it. Required in `gitops` mutation mode. */
      repository?: string;
      /** One file per project; must contain `{projectId}`. Default `gcp-spend-budgets/{projectId}.json`. */
      pathTemplate?: string;
      /** Target branch of the merge requests. Default: the repository's default branch, through gcp-core. */
      baseBranch?: string;
      /**
       * Write a project's hard cap in its budget file, as information. Default false. Copy the new
       * `budget-file.schema.json` into the budgets repository first: the previous one refuses the fields. With it on,
       * a hard cap takes effect when the change request of its file is merged.
       */
      writeHardCap?: boolean;
    };
    notifications?: {
      /** E-mail addresses told about exception requests (through gcp-core notifications). */
      finopsRecipients?: string[];
      /** Also record an ITSM event for each exception request (through gcp-core ITSM). Default false. */
      itsm?: boolean;
    };
    exceptions?: {
      /** Days before the end of an exception at which a hard cap that comes back is told again. Default 3. */
      capReturnReminderDays?: number;
      /** The furthest last day an approval can be given, in days from today. Default 366. */
      maxDays?: number;
    };
    billingExport?: {
      enabled?: boolean;
      /** `<project>.<dataset>.<table>` of the standard usage cost export. */
      bigqueryTable?: string;
      location?: string;
      scanScheduleCron?: string;
      /** Safety cap per query, in bytes, as a string. */
      maxBytesBilled?: string;
    };
    /** Policy per environment; the environment names are adopter values. */
    environments?: {
      [name: string]: {
        defaultThreshold?: number;
        minSelfServiceThreshold?: number;
        maxSelfServiceThreshold?: number;
        allowHardCap?: boolean;
        allowedCapModes?: 'soft_only' | 'soft_or_hard' | 'hard_admin_only';
        defaultHardCapMarginPct?: number;
        maxHardCapMarginPct?: number;
      };
    };
    pacing?: {
      enabled?: boolean;
      mode?: 'proportional' | 'weekly';
      multiplier?: number;
      maxWeeklySharePct?: number;
      minCostFloor?: number;
    };
    growthDetection?: {
      baselineDays?: number;
      minBaselineDays?: number;
      minCost24h?: number;
      criticalMinCost24h?: number;
      criticalGrowthFactor?: number;
      warningGrowthFactor?: number;
      infoGrowthFactor?: number;
      minRobustZ?: number;
      criticalDoublingHours?: number;
      baselineFloor?: number;
    };
    alerts?: {
      /** Hours without a new signal after which an alert is resolved (default 48). */
      quietHoursToResolve?: number;
      /**
       * E-mail contacts typed per project. api: off without a project and an accepted domain. gitops: off unless
       * writeToGit is true and a domain is accepted.
       */
      contacts?: {
        /** api: project the Cloud Monitoring notification channels are created in. */
        channelProject?: string;
        /** Domains an address may belong to (exact match). Empty (default): nothing is accepted. */
        allowedDomains?: string[];
        /**
         * gitops: offer the contacts. THE ADDRESSES ARE PUBLISHED in the Git repository of the budget files and stay
         * in its history. Update the schema copy and Terraform there first. Default false.
         */
        writeToGit?: boolean;
      };
    };
    enforcement?: {
      /**
       * gcp-native-spend-cap (default), reversible-workload-stop, webhook, dry-run, or custom-<name> added by a module.
       */
      defaultProvider?: string;
      /** Oldest billing export a hard cap may be decided on, in hours (default 24). */
      maxExportAgeHours?: number;
      /** Most provider calls of one run of the enforce-caps job (default 5). */
      maxCapsPerRun?: number;
      /** Cron of the enforce-caps job (default every 2 hours). */
      scheduleCron?: string;
      /** gcp-native-spend-cap: not available without services and an allowed environment or project. */
      nativeSpendCap?: {
        /** AEFD-7695-64FA, C7E2-9256-1C43, 152E-C115-5142, 29E7-DA93-CA13. */
        services?: string[];
        environments?: string[];
        projects?: string[];
        /** Project label key that excludes; default spend-cap-exempt. */
        excludeLabel?: string;
      };
      /** reversible-workload-stop: not available without a resource type and an allowed environment or project. */
      reversibleWorkloadStop?: {
        environments?: string[];
        projects?: string[];
        /** Label key that excludes a project, VM or service; default spend-cap-exempt. */
        excludeLabel?: string;
        /** Default false. */
        computeEngine?: boolean;
        cloudRunRegions?: string[];
        /** 1 to 500, default 100. */
        maxResources?: number;
      };
      webhook?: {
        /** https only. */
        url?: string;
        /** Exact host names the url may name; the address must be public. */
        allowedHosts?: string[];
        /**
         * HMAC key of the request signature, at least 32 characters.
         * @visibility secret
         */
        signingSecret?: string;
        /** @visibility secret */
        bearerToken?: string;
        /** 1 to 60, default 10. */
        timeoutSeconds?: number;
      };
    };
  };
}
