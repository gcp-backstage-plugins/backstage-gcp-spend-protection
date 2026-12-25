/**
 * `enforcement.nativeSpendCap` (issue #25): where the `gcp-native-spend-cap` provider may arm Google spend caps.
 * Nothing by default: without a service and an allow-listed project or environment the provider is not available.
 */
import { z } from 'zod';

/**
 * The services a spend cap budget accepts, by Cloud Billing service id
 * (https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps#eligible-services, read 2026-12-25).
 *
 * @public
 */
export const SPEND_CAP_SERVICES = {
  'AEFD-7695-64FA': { key: 'gemini', name: 'Gemini API' },
  'C7E2-9256-1C43': { key: 'agents', name: 'Gemini Enterprise Agent Platform' },
  '152E-C115-5142': { key: 'run', name: 'Cloud Run' },
  '29E7-DA93-CA13': { key: 'functions', name: 'Cloud Run functions' },
} as const;

/** A project label of this key keeps the project out of the Google providers. @public */
export const DEFAULT_EXCLUDE_LABEL = 'spend-cap-exempt';

/** @public */
export interface NativeSpendCapConfig {
  services: Array<keyof typeof SPEND_CAP_SERVICES>;
  /** A project is allowed when its environment or its id is listed. */
  environments: string[];
  projects: string[];
  excludeLabel: string;
}

const names = z.array(z.string().min(1)).default([]);

export const nativeSpendCapSchema = z
  .strictObject({
    services: z
      .array(
        z.enum(
          Object.keys(SPEND_CAP_SERVICES) as [
            keyof typeof SPEND_CAP_SERVICES,
            ...Array<keyof typeof SPEND_CAP_SERVICES>,
          ],
        ),
      )
      .default([])
      .transform(list => [...new Set(list)]),
    environments: names,
    projects: names,
    excludeLabel: z.string().min(1).default(DEFAULT_EXCLUDE_LABEL),
  })
  .optional();
