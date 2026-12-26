/**
 * `enforcement.reversibleWorkloadStop` (issue #24). Nothing by default: without a resource type and an allow-listed
 * project or environment the provider is not available.
 */
import { z } from 'zod';
import { DEFAULT_EXCLUDE_LABEL } from './nativeSpendCap';

/** @public */
export interface WorkloadStopConfig {
  /** A project is allowed when its environment or its id is listed. */
  environments: string[];
  projects: string[];
  /** A project, VM or service carrying this label key is never stopped. */
  excludeLabel: string;
  /** Stop Compute Engine VMs. */
  computeEngine: boolean;
  /** Regions whose Cloud Run services are scaled to zero. */
  cloudRunRegions: string[];
  /** Most resources one cap stops. */
  maxResources: number;
}

const names = z.array(z.string().min(1)).default([]);

export const workloadStopSchema = z
  .strictObject({
    environments: names,
    projects: names,
    excludeLabel: z.string().min(1).default(DEFAULT_EXCLUDE_LABEL),
    computeEngine: z
      .union([z.boolean(), z.enum(['true', 'false']).transform(v => v === 'true')])
      .default(false),
    cloudRunRegions: z
      .array(z.string().regex(/^[a-z]+(-[a-z]+)*[0-9]$/))
      .default([]),
    maxResources: z.coerce.number().int().min(1).max(500).default(100),
  })
  .optional();
