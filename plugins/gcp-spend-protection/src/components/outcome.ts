import { GcpSpendApiError } from '../api/GcpSpendClient';

/** Refused before anything was done, whatever the status says. */
const NOTHING_DONE = ['PROVIDER_UNAVAILABLE', 'UPSTREAM_UNAVAILABLE'];

/**
 * Whether a failed call leaves it unknown what was done. A refusal of the backend is certain. A time-out, a lost
 * connection, an answer that cannot be read or an error of a proxy or of the server is not: it may have been done.
 */
export function unknownOutcome(e: unknown): boolean {
  if (!(e instanceof GcpSpendApiError)) return true;
  if (NOTHING_DONE.includes(e.code)) return false;
  return e.status >= 500 || e.status === 408;
}
