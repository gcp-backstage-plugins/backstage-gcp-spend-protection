import { useLayoutEffect, useRef } from 'react';
import { Alert, Button } from '@backstage/ui';

/**
 * A read that failed, with its retry. Retry keeps the focus while it reads; when the alert goes with it, what was
 * around the alert takes the focus.
 */
export function RetryAlert(props: {
  title: string;
  status?: 'danger' | 'warning';
  retrying: boolean;
  onRetry: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current!;
    const around = node.parentElement!;
    return () => {
      if (!node.contains(document.activeElement)) return;
      // Once the alert is gone, and what replaces it is there.
      setTimeout(() => {
        if (document.activeElement !== document.body) return;
        const to = around.isConnected ? around : document.querySelector('h1');
        if (!to) return;
        if (!to.hasAttribute('tabindex')) to.setAttribute('tabindex', '-1');
        (to as HTMLElement).focus();
      });
    };
  }, []);
  return (
    <div ref={box}>
      <Alert
        role="alert"
        status={props.status ?? 'danger'}
        icon
        title={props.title}
        customActions={
          // Not disabled nor "pending" while it reads: it keeps the focus it has.
          <Button variant="secondary" onPress={props.onRetry}>
            {props.retrying ? 'Retrying…' : 'Retry'}
          </Button>
        }
      />
    </div>
  );
}
