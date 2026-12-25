import { clsx, type ClassValue } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

// The type scale of styles.css: without this `text-compact` counts as a colour and is dropped.
const twMerge = extendTailwindMerge({
  extend: { theme: { text: ['section', 'body', 'compact', 'control', 'caption', 'meta'] } },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
