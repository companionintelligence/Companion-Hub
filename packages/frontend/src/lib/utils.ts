import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// The kit's named type and spacing utilities can be overridden just like Tailwind's built-ins.
// Without this, a text color removes text-card-title and p-3 fails to replace p-ci-panel-padding.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['card-title'],
      spacing: ['ci-icon-size', 'ci-icon-size-lg', 'ci-icon-gap', 'ci-panel-padding', 'ci-section-gap'],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
