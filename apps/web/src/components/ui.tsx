import type { ProviderSpec } from "@ftd/shared";
import { cn } from "../lib/utils";

/** Small shadcn-style primitives (no registry fetch; hand-rolled on Tailwind 4). */

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-2xl border border-zinc-800/80 bg-zinc-900/65 p-5 shadow-lg shadow-black/10 backdrop-blur sm:p-6",
        className,
      )}
      {...props}
    />
  );
}

export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn("text-sm font-medium text-zinc-400", className)} {...props} />;
}

export function CardValue({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn("mt-2 text-3xl font-semibold tracking-tight", className)} {...props} />;
}

export function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "outline" | "ghost" | "destructive";
  size?: "default" | "sm";
}) {
  return (
    <button
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 disabled:pointer-events-none disabled:opacity-50",
        size === "sm" ? "px-2.5 py-1 text-xs" : "px-3.5 py-2 text-sm",
        variant === "default" && "bg-zinc-100 text-zinc-900 hover:bg-white",
        variant === "outline" && "border border-zinc-700 bg-transparent text-zinc-100 hover:bg-zinc-800",
        variant === "ghost" && "bg-transparent text-zinc-300 hover:bg-zinc-800",
        variant === "destructive" && "bg-red-600/90 text-white hover:bg-red-600",
        className,
      )}
      {...props}
    />
  );
}

export function Input({
  className,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        "w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none placeholder:text-zinc-600 focus:border-zinc-500",
        className,
      )}
      {...props}
    />
  );
}

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      className={cn("mb-1.5 block text-xs font-medium text-zinc-400", className)}
      {...props}
    />
  );
}

export function Select({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        "w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-zinc-500",
        className,
      )}
      {...props}
    />
  );
}

/** On/off switch used for settings that are saved as soon as they change. */
export function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50",
        checked ? "border-emerald-700 bg-emerald-900/60" : "border-zinc-700 bg-zinc-800",
      )}
    >
      <span
        className={cn(
          "inline-block size-3.5 rounded-full bg-zinc-200 transition-transform",
          checked ? "translate-x-[18px]" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

/**
 * Usage of a monthly quota. `value` is the used percentage; `threshold` draws
 * the marker at which the DNS switcher moves traffic to the next host.
 */
export function ProgressBar({ value, threshold }: { value: number | null; threshold?: number }) {
  const pct = value === null ? null : Math.max(0, Math.min(100, value));
  const over = value !== null && threshold !== undefined && value >= threshold;
  return (
    <div className="h-2 w-full min-w-[96px] overflow-hidden rounded-full bg-zinc-800" title={value === null ? "No usage data" : `${value}% used`}>
      {pct !== null && (
        <div
          className={cn("h-full rounded-full", over ? "bg-red-500" : pct >= 70 ? "bg-amber-500" : "bg-emerald-500")}
          style={{ width: `${Math.max(pct, 1.5)}%` }}
        />
      )}
      {threshold !== undefined && (
        <div className="relative h-0">
          <div className="absolute h-2 w-0.5 -translate-y-2 bg-zinc-300" style={{ left: `${Math.min(100, threshold)}%` }} />
        </div>
      )}
    </div>
  );
}

/** Coloured message box for the outcome of an action (check, switch, apply, run). */
export function Callout({
  tone = "default",
  title,
  className,
  children,
}: {
  tone?: "default" | "green" | "amber" | "red";
  title?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2 text-sm",
        tone === "default" && "border-zinc-800 bg-zinc-950/60 text-zinc-300",
        tone === "green" && "border-emerald-800/60 bg-emerald-950/40 text-emerald-200",
        tone === "amber" && "border-amber-800/60 bg-amber-950/40 text-amber-200",
        tone === "red" && "border-red-800/60 bg-red-950/40 text-red-200",
        className,
      )}
    >
      {title && <div className="mb-0.5 font-medium">{title}</div>}
      <div className="break-words text-xs leading-relaxed">{children}</div>
    </div>
  );
}

/** Collapsible JSON block for request previews and run summaries. */
export function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="max-w-[520px] overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 p-2 text-[11px] leading-snug text-zinc-400">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function Badge({
  className,
  tone = "default",
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & { tone?: "default" | "green" | "amber" | "red" }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
        tone === "default" && "border-zinc-700 text-zinc-300",
        tone === "green" && "border-emerald-800/60 bg-emerald-900/30 text-emerald-300",
        tone === "amber" && "border-amber-800/60 bg-amber-900/30 text-amber-300",
        tone === "red" && "border-red-800/60 bg-red-900/30 text-red-300",
        className,
      )}
      {...props}
    />
  );
}

/**
 * Commercial-safe badge used across every provider list in the dashboard.
 * A provider can be commercial-safe and still carry a free-tier caveat
 * (Supabase: paused after 7 idle days) - shown as a second amber badge.
 */
export function TierBadge({ tier, warning }: { tier: ProviderSpec["tier"]; warning?: string | null }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {tier === "commercial_safe" ? (
        <Badge tone="green">commercial-safe</Badge>
      ) : (
        <Badge tone="amber" title="Provider terms restrict commercial use of the free tier">
          non-commercial
        </Badge>
      )}
      {warning && (
        <Badge tone="amber" title={warning}>
          auto-pause warning
        </Badge>
      )}
    </span>
  );
}
