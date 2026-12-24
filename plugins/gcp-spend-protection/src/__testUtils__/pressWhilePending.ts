import { act, fireEvent } from '@testing-library/react';

/** A key goes to the focused element, or to the body when nothing has the focus. */
export function pressKey(key: 'Enter' | 'Escape') {
  fireEvent.keyDown(document.activeElement!, { key });
  fireEvent.keyUp(document.activeElement!, { key });
}

/**
 * Presses `button` with the keyboard, presses it again while `call` is still running (it must run once), then makes
 * the call fail. A browser takes the focus away from a control that becomes disabled, and jsdom does not: the button
 * must therefore keep the focus without ever being disabled. The next key then goes where a user's key would.
 */
export async function pressWhilePending(
  button: HTMLElement,
  call: jest.Mock,
  failure: Error = new Error('refused'),
) {
  let fail = (_: Error) => {};
  call.mockImplementation(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  act(() => button.focus());
  pressKey('Enter');
  expect(button).not.toHaveAttribute('disabled');
  expect(button).toHaveFocus();
  pressKey('Enter');
  fireEvent.click(button);
  expect(call).toHaveBeenCalledTimes(1);
  await act(async () => fail(failure));
}
