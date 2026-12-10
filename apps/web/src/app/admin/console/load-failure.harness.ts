import { expect } from 'vitest';

import { CONSOLE_PANEL_CLASS } from './console-table';

/** Assert the admin load failure recipe and return its retry button. */
export function expectLoadFailurePanel(root: HTMLElement, message: string): HTMLButtonElement {
  const alert = root.querySelector<HTMLElement>('[role="alert"]');
  expect(alert).not.toBeNull();
  for (const token of CONSOLE_PANEL_CLASS.split(' '))
    expect(alert!.classList.contains(token)).toBe(true);
  const sentence = alert!.querySelector('p');
  expect(sentence?.textContent?.replace(/\s+/g, ' ').trim()).toBe(message);
  for (const token of ['text-t-16', 'font-semibold', 'text-(--text-primary)']) {
    expect(sentence?.classList.contains(token)).toBe(true);
  }
  const button = alert!.querySelector<HTMLButtonElement>('button');
  expect(button?.textContent?.trim()).toBe('Try again');
  expect(button?.getAttribute('data-variant')).toBe('secondary');
  expect(button?.classList.contains('mt-4')).toBe(true);
  return button!;
}
