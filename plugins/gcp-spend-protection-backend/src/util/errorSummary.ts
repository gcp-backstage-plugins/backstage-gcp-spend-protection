import { safeErrorSummary } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { noAddress } from './noAddress';

/**
 * What a job run, an audit row or a log line may say about an error (SUITE.md §5: no raw provider text): the suite
 * code, and gcp-core's redacted message; an unknown error is `INTERNAL: Internal error`.
 */
export function errorSummary(error: unknown): string {
  const { code, message } = safeErrorSummary(error);
  return message ? `${code}: ${noAddress(message)}` : code;
}
