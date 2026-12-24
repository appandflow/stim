import type { InputKey } from './protocol.ts';

const keys = { '\n': 'return', '\t': 'tab', '\b': 'backspace' } as const;

export function androidTextParts(text: string): (string | InputKey[])[] {
  return text
    .split(/([\n\t\b]+)/)
    .filter(Boolean)
    .map((part) => (/^[\n\t\b]/.test(part) ? Array.from(part, (key) => keys[key as keyof typeof keys]) : part));
}
