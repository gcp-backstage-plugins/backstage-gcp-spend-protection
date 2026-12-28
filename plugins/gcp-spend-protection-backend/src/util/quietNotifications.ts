/**
 * The notification provider as the plugin uses it: what it says of a failure, answered or thrown, holds no address.
 * Every mail of the plugin goes through it.
 */
import type { NotificationProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { noAddress } from './noAddress';

export function quietNotifications(
  provider: NotificationProvider,
): NotificationProvider {
  return {
    id: provider.id,
    async send(message) {
      try {
        const sent = await provider.send(message);
        return sent.error ? { ...sent, error: noAddress(sent.error) } : sent;
      } catch (e) {
        if (e instanceof Error) e.message = noAddress(e.message);
        throw e;
      }
    },
  };
}
