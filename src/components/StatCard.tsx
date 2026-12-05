import type { LucideIcon } from "lucide-react";

type Tone = "brand" | "emerald" | "amber" | "slate" | "rose";

const DOT: Record<Tone, string> = {
  brand: "bg-[#6b8fff]",
  emerald: "bg-[#8fbb9a]",
  amber: "bg-[#c9b28a]",
  slate: "bg-[#8f8f8f]",
  rose: "bg-[#c98a88]",
};

/** Thẻ chỉ số chuẩn OpenCode Console — phẳng, hairline 1px, số tabular-nums. */
export function StatCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = "brand",
}: {
  label: string;
  value: string;
  hint?: string;
  icon?: LucideIcon;
  tone?: Tone;
}) {
  return (
    <div className="card p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.06em] text-[#8f8f8f]">
          <span className={`h-1.5 w-1.5 rounded-full ${DOT[tone]}`} />
          <span>{label}</span>
        </div>
        {Icon ? <Icon className="h-4 w-4 text-[#878787]" aria-hidden="true" /> : null}
      </div>
      <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-[#fafafa] tabular-nums">{value}</div>
      {hint ? <div className="mt-1 text-xs text-[#878787]">{hint}</div> : null}
    </div>
  );
}