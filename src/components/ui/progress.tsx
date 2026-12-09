"use client"

import * as React from "react"
import { Progress as ProgressPrimitive, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress"
import { cn, withClass } from "@/lib/utils"

/**
 * Thin track at the true ratio, 0–100. `tone="brand"` (gold) is bonding progress toward $25k; `tone="up"` a gain;
 * the default fill is ink. The fill animates scale-x, not width.
 */
function Progress({
  className,
  value,
  tone = "ink",
  ...props
}: Omit<React.ComponentProps<typeof ProgressPrimitive>, "min" | "max"> & { tone?: "ink" | "up" | "brand" | "soft" }) {
  const v = value === null ? null : Math.max(0, Math.min(100, value ?? 0))
  return (
    <ProgressPrimitive value={v} min={0} max={100} className={withClass("w-full", className)} {...props}>
      <ProgressTrack className="relative flex h-1.5 w-full items-center overflow-hidden rounded-full bg-raised">
        <ProgressIndicator
          className={cn(
            "h-full w-full origin-left scale-x-(--progress-value) rounded-full motion-safe:transition-transform motion-safe:duration-[600ms] motion-safe:ease-out-strong",
            tone === "up" ? "bg-up" : tone === "brand" ? "bg-brand" : tone === "soft" ? "bg-soft" : "bg-ink"
          )}
        />
      </ProgressTrack>
    </ProgressPrimitive>
  )
}

export { Progress }
