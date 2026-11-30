"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

type Window = { used_percentage: number; resets_at: number } | null | undefined;
type Usage = { at: number; five_hour: Window; seven_day: Window } | null;

const resetLabel = (epochSeconds: number) =>
  new Date(epochSeconds * 1000).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

function Bar({ label, window, now }: { label: string; window: Window; now: number }) {
  // Claude Code drops a window once it resets, so a missing or past window reads as 0%.
  const live = window && window.resets_at * 1000 > now ? window : null;
  const pct = Math.min(100, Math.round(live?.used_percentage ?? 0));
  return (
    <div>
      <div className="flex justify-between gap-2 text-xs">
        <span>{label}</span>
        <span className="text-muted-foreground tabular-nums">
          {live && `Resets ${resetLabel(live.resets_at)}  `}
          {pct}%
        </span>
      </div>
      <div className="mt-1 h-1.5 rounded-full bg-muted">
        <div className={cn("h-full rounded-full", pct >= 75 ? "bg-warning" : "bg-primary")} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** The plan's 5-hour and weekly limits, as Claude Code's status line last saw them. */
export function PlanLimits() {
  const [{ usage, now }, setState] = useState<{ usage: Usage; now: number }>({ usage: null, now: 0 });
  useEffect(() => {
    const load = () =>
      fetch("/api/usage")
        .then((r) => (r.ok ? r.json() : null))
        .then((u: Usage) => setState({ usage: u, now: Date.now() }), () => {});
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="space-y-2 bg-background px-5 py-3">
      <Bar label="5-hour limit" window={usage?.five_hour} now={now} />
      <Bar label="Weekly · all models" window={usage?.seven_day} now={now} />
      <div className="text-xs text-faint">
        {usage ? `from Claude Code, ${new Date(usage.at * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}` : "waiting for a Claude Code session"}
      </div>
    </div>
  );
}
