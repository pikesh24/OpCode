import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

/**
 * Every variant shares the same radius (rounded-md → --radius) and the same
 * focus treatment. Elevation comes only from shadow-panel; nothing invents
 * its own shadow.
 */
const buttonVariants = cva(
  cn(
    'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md',
    'font-medium transition-colors duration-100 select-none',
    'disabled:pointer-events-none disabled:opacity-40',
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
  ),
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-panel hover:bg-amber-300 active:bg-amber-500',
        secondary:
          'bg-secondary text-secondary-foreground border border-ink-750 hover:bg-ink-750 hover:text-ink-050',
        outline:
          'border border-ink-800 bg-transparent text-ink-100 hover:bg-ink-850 hover:border-ink-750',
        ghost: 'bg-transparent text-ink-400 hover:bg-ink-850 hover:text-ink-050',
        destructive:
          'bg-transparent text-ink-400 hover:bg-coral-500/12 hover:text-coral-400',
        run: cn(
          'bg-green-400/10 text-green-400 border border-green-400/25',
          'hover:bg-green-400/18 hover:border-green-400/45 hover:text-green-400',
        ),
      },
      size: {
        xs: 'h-6 px-1.5 text-[11px] tracking-wide',
        sm: 'h-7 px-2.5 text-xs',
        default: 'h-8 px-3 text-[13px]',
        icon: 'size-7',
        'icon-sm': 'size-6',
      },
    },
    defaultVariants: {
      variant: 'ghost',
      size: 'default',
    },
  },
)

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'button'
  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
}

export { Button, buttonVariants }
