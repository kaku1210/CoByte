import type { ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { resolveEmbedText, tr, type IosEmbedLocale, type LocalizedEmbedText } from "../i18n";

export type BadgeTone = "neutral" | "info" | "success" | "warning" | "error";

const BADGE_CLASSES: Readonly<Record<BadgeTone, string>> = {
  neutral: "bg-secondary text-secondary-foreground border-border",
  info: "bg-info/15 text-info border-info/30",
  success: "bg-success/15 text-success border-success/30",
  warning: "bg-warning-surface text-warning border-warning/30",
  error: "bg-error-surface text-error border-error/30",
};

export function PillBadge({
  tone = "neutral",
  children,
}: {
  readonly tone?: BadgeTone | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${BADGE_CLASSES[tone]}`}
    >
      {children}
    </span>
  );
}

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

const BUTTON_CLASSES: Readonly<Record<ButtonVariant, string>> = {
  primary: "bg-primary text-primary-foreground active:opacity-85",
  secondary: "bg-secondary text-secondary-foreground border border-border active:bg-accent",
  ghost: "bg-transparent text-foreground active:bg-secondary",
  danger: "bg-destructive text-destructive-foreground active:opacity-85",
};

export function TouchButton({
  variant = "secondary",
  disabled,
  onClick,
  ariaLabel,
  compact,
  children,
}: {
  readonly variant?: ButtonVariant | undefined;
  readonly disabled?: boolean | undefined;
  readonly onClick?: (() => void) | undefined;
  readonly ariaLabel?: string | undefined;
  readonly compact?: boolean | undefined;
  readonly children: ReactNode;
}) {
  const sizeClass = compact ? "min-h-9 px-3 text-xs" : "min-h-11 px-3.5 text-sm";
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={ariaLabel}
      className={`inline-flex items-center justify-center gap-1.5 rounded-xl font-medium transition-opacity disabled:opacity-40 ${sizeClass} ${BUTTON_CLASSES[variant]}`}
    >
      {children}
    </button>
  );
}

export function SegmentedTabs<T extends string>({
  items,
  active,
  onChange,
}: {
  readonly items: ReadonlyArray<{
    readonly id: T;
    readonly label: string;
    readonly badge?: number | string | undefined;
  }>;
  readonly active: T;
  readonly onChange: (id: T) => void;
}) {
  return (
    <div className="flex gap-1 overflow-x-auto rounded-xl border border-border bg-card p-1">
      {items.map((item) => {
        const selected = item.id === active;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onChange(item.id)}
            className={`flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors ${
              selected
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground active:bg-secondary"
            }`}
          >
            <span>{item.label}</span>
            {item.badge !== undefined && item.badge !== 0 ? (
              <span
                className={`rounded-full px-1.5 py-0.5 text-xs ${
                  selected
                    ? "bg-primary-foreground/20 text-primary-foreground"
                    : "bg-secondary text-foreground"
                }`}
              >
                {item.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function ToggleSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  readonly checked: boolean;
  readonly disabled?: boolean | undefined;
  readonly label: string;
  readonly onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-8 w-14 shrink-0 items-center rounded-full border transition-colors disabled:opacity-40 ${
        checked ? "border-primary bg-primary" : "border-border bg-secondary"
      }`}
    >
      <span
        className={`inline-block h-6 w-6 rounded-full bg-foreground transition-transform ${
          checked ? "translate-x-7 bg-primary-foreground" : "translate-x-1"
        }`}
      />
    </button>
  );
}

export function ErrorBanner({
  message,
  onRetry,
  locale = "en",
}: {
  readonly message: LocalizedEmbedText | string;
  readonly onRetry?: (() => void) | undefined;
  readonly locale?: IosEmbedLocale | undefined;
}) {
  const resolvedMessage = resolveEmbedText(locale, message);
  return (
    <div className="flex items-start gap-2.5 rounded-xl border border-error/30 bg-error-surface p-3 text-xs text-error">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0 flex-1 break-words">{resolvedMessage}</div>
      {onRetry ? (
        <TouchButton variant="ghost" compact onClick={onRetry}>
          <RefreshCw className="h-3.5 w-3.5" />
          {tr(locale, "Retry", "重试")}
        </TouchButton>
      ) : null}
    </div>
  );
}

export function EmptyState({
  title,
  detail,
  action,
}: {
  readonly title: string;
  readonly detail?: string | undefined;
  readonly action?: ReactNode | undefined;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-card px-5 py-8 text-center">
      <div className="text-sm font-medium text-foreground">{title}</div>
      {detail ? <div className="max-w-xs text-xs text-muted-foreground">{detail}</div> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function SectionTitle({
  title,
  right,
}: {
  readonly title: string;
  readonly right?: ReactNode | undefined;
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-1">
      <h2 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
        {title}
      </h2>
      {right}
    </div>
  );
}
