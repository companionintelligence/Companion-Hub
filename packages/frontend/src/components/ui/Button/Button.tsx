import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium cursor-pointer transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'bg-button-primary text-button-primary-foreground shadow-sm hover:bg-button-primary-hover',
        destructive: 'bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90',
        outline: 'border border-input bg-ci-control-bg shadow-sm hover:bg-ci-control-bg-hover hover:text-foreground',
        secondary: 'bg-secondary text-secondary-foreground shadow-sm hover:bg-secondary/80',
        ghost: 'hover:bg-accent hover:text-accent-foreground',
        link: 'text-link underline-offset-4 hover:text-link-hover hover:underline',
        success: 'bg-success text-success-foreground shadow hover:bg-success/90',
        warning: 'bg-warning text-warning-foreground shadow hover:bg-warning/90',
        info: 'bg-info text-info-foreground shadow hover:bg-info/90',
      },
      size: {
        default: 'h-9 px-4 py-2',
        sm: 'h-8 rounded-md px-3 text-xs',
        lg: 'h-10 rounded-md px-8',
        icon: 'ci-icon-button size-8',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  loading?: boolean;
  intent?: 'default' | 'primary' | 'secondary' | 'success' | 'warning' | 'danger' | 'info' | 'dark' | 'light';
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, intent, size, asChild = false, loading, children, disabled, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';

    // Map intent to variant if variant is not provided
    // We prioritize the explicit 'variant' prop if it exists.
    let finalVariant = variant;

    if (!finalVariant && intent) {
      const intentMap: Record<string, ButtonProps['variant']> = {
        default: 'default',
        primary: 'default',
        secondary: 'secondary',
        success: 'success',
        warning: 'warning',
        danger: 'destructive',
        info: 'info',
        dark: 'secondary',
        light: 'ghost',
      };
      finalVariant = intentMap[intent];
    }

    // Default to 'default' if nothing set
    if (!finalVariant) {
      finalVariant = 'default';
    }

    return (
      <Comp
        className={cn(buttonVariants({ variant: finalVariant, size, className }))}
        ref={ref}
        disabled={disabled || loading}
        aria-busy={loading ? true : undefined}
        {...props}
      >
        {asChild ? (
          children
        ) : (
          <>
            {loading && <Loader2 aria-hidden className={cn('size-ci-icon-size shrink-0 animate-spin', size !== 'icon' && 'me-ci-icon-gap')} />}
            {children}
          </>
        )}
      </Comp>
    );
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };
