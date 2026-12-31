import { fieldStyles, textInputStyles } from '@/components/ui/field-styles';
import * as React from 'react';
import { cn } from '@/lib/utils';
import { splitNamedLabel } from '@/lib/named-label';

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  error?: string;
  label?: string | React.ReactNode;
  helpText?: string | React.ReactNode;
  isInvalid?: boolean;
}

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type = 'text', error, label, helpText, isInvalid, children, id, name, 'aria-describedby': describedByProp, ...props }, ref) => {
    const errorId = React.useId();
    const helpId = React.useId();
    const describedBy = [describedByProp, helpText ? helpId : undefined, error ? errorId : undefined].filter(Boolean).join(' ') || undefined;
    const labelParts = label ? splitNamedLabel(label) : null;

    return (
      <div className={cn('space-y-2', className)}>
        {labelParts && (
          <div className="flex items-center text-sm font-medium leading-snug peer-disabled:cursor-not-allowed peer-disabled:opacity-70">
            <label htmlFor={id || name}>{labelParts.named}</label>
            {labelParts.extra}
          </div>
        )}
        <div className="relative">
          <input
            ref={ref}
            type={type}
            name={name}
            id={id || name}
            aria-invalid={error || isInvalid ? true : undefined}
            aria-describedby={describedBy}
            className={cn(
              fieldStyles,
              textInputStyles,
              'flex h-9 w-full rounded-md px-3 py-1 shadow-sm',
              (error || isInvalid) && 'border-destructive focus-visible:ring-destructive',
            )}
            {...props}
          />
          {children}
        </div>
        {helpText && (
          <p id={helpId} className="text-[0.8rem] text-muted-foreground">
            {helpText}
          </p>
        )}
        {error && (
          <p id={errorId} role="alert" className="text-[0.8rem] font-medium text-destructive">
            {error}
          </p>
        )}
      </div>
    );
  },
);
Input.displayName = 'Input';

export { Input };
