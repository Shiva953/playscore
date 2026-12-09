"use client"

import * as React from "react"
import {
  Slider as SliderPrimitive,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider"
import { withClass } from "@/lib/utils"

/** One thumb. The thumb is the slider and the root a group around it, so both take the accessible name. */
function Slider({
  className,
  "aria-label": ariaLabel,
  onValueChange,
  ...props
}: Omit<React.ComponentProps<typeof SliderPrimitive>, "value" | "defaultValue" | "onValueChange"> & {
  value?: number
  defaultValue?: number
  onValueChange?: (value: number) => void
}) {
  return (
    <SliderPrimitive
      aria-label={ariaLabel}
      className={withClass("relative flex w-full touch-none items-center select-none data-disabled:opacity-50", className)}
      onValueChange={onValueChange ? (v) => onValueChange(Array.isArray(v) ? (v[0] ?? 0) : v) : undefined}
      {...props}
    >
      <SliderControl className="flex h-5 w-full items-center">
        <SliderTrack className="relative h-1.5 w-full grow rounded-full bg-raised">
          <SliderIndicator className="absolute inset-y-0 start-(--slider-indicator-start) w-(--slider-indicator-size) rounded-full bg-primary" />
          <SliderThumb
            aria-label={ariaLabel}
            className="absolute top-1/2 left-(--slider-thumb-position) block size-3 -translate-1/2 rounded-full border border-ring bg-white ring-ring/50 transition-[box-shadow] after:absolute after:-inset-2 hover:ring-3 focus-visible:ring-3 focus-visible:outline-hidden data-dragging:ring-3"
          />
        </SliderTrack>
      </SliderControl>
    </SliderPrimitive>
  )
}

export { Slider }
