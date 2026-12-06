import type { ReactNode } from "react";

/** Four registration marks around a block, as on the corners of a print. */
export function Corners({ className = "" }: { className?: string }) {
  const base = `pointer-events-none absolute h-4 w-4 border-ink ${className}`;
  return (
    <>
      <span className={`${base} left-0 top-0 border-l-2 border-t-2`} aria-hidden />
      <span className={`${base} right-0 top-0 border-r-2 border-t-2`} aria-hidden />
      <span className={`${base} bottom-0 left-0 border-b-2 border-l-2`} aria-hidden />
      <span className={`${base} bottom-0 right-0 border-b-2 border-r-2`} aria-hidden />
    </>
  );
}

/** Poster-style page title: sheet code, a solid line and an outlined line. */
export function PageHeader({
  code,
  meta,
  title,
  outline,
  children,
  action,
}: {
  code: string;
  meta: string;
  title: string;
  outline: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <header className="page-enter border-b-[1.5px] border-ink pb-6">
      <div className="flex items-start justify-between gap-4">
        <div className="label flex flex-wrap items-center gap-x-4 gap-y-2 text-ink/80">
          <span className="bg-ink px-2 py-1 text-paper">{code}</span>
          <span>{meta}</span>
        </div>
        {action}
      </div>
      <div className="mt-5 grid gap-5 lg:grid-cols-12 lg:items-end lg:gap-10">
        <h1 className="font-display text-[clamp(2.6rem,9vw,5.5rem)] uppercase leading-[0.98] lg:col-span-6">
          <span className="line-mask">
            <span>{title}</span>
          </span>
          <span className="line-mask">
            <span className="outline-text" style={{ ["--d" as string]: "90ms" }}>
              {outline}
            </span>
          </span>
        </h1>
        <p className="fade-up max-w-[62ch] text-[15px] leading-relaxed text-ink/85 lg:col-span-6 lg:pb-2" style={{ ["--d" as string]: "200ms" }}>
          {children}
        </p>
      </div>
    </header>
  );
}

export function Notice({
  tone = "warn",
  title,
  children,
}: {
  tone?: "warn" | "stop" | "ok";
  title?: string;
  children: ReactNode;
}) {
  const bar = tone === "stop" ? "bg-signal" : tone === "ok" ? "bg-borrow" : "bg-coin";
  return (
    <div role={tone === "stop" ? "alert" : "status"} className="box fade-up flex bg-paper">
      <span className={`w-2.5 shrink-0 ${bar}`} aria-hidden />
      <div className="min-w-0 px-4 py-3">
        {title && <div className="label mb-1.5 font-semibold">{title}</div>}
        <div className="break-words font-mono text-xs leading-relaxed">{children}</div>
      </div>
    </div>
  );
}

/** One labelled figure in a ruled box. `invert` makes the black box of the row. */
export function DataBox({
  label,
  value,
  note,
  invert,
  className = "",
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  invert?: boolean;
  className?: string;
}) {
  return (
    <div className={`box min-w-0 px-3.5 py-3 ${invert ? "bg-ink text-paper" : ""} ${className}`}>
      <div className={`label ${invert ? "text-paper/70" : "text-ink/65"}`}>{label}</div>
      <div className="mt-2 truncate font-mono text-base font-semibold tabular-nums">{value}</div>
      {note && (
        <div className={`mt-1 font-mono text-[11px] ${invert ? "text-paper/70" : "text-ink/65"}`}>
          {note}
        </div>
      )}
    </div>
  );
}
