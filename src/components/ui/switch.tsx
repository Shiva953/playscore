"use client"

import * as React from "react"
import { Switch as SwitchPrimitive, SwitchThumb } from "@ui-sdk/react/switch"
import { withClass } from "@/lib/utils"

function Switch({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof SwitchPrimitive> & { size?: "sm" | "default" }) {
  return (
    <SwitchPrimitive
      data-size={size}
      className={withClass(
        "peer group/switch relative inline-flex shrink-0 items-center rounded-full border border-transparent bg-input/80 transition-[background-color,border-color] outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ink data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-50 data-[size=default]:h-[18.4px] data-[size=default]:w-[32px] data-[size=sm]:h-[14px] data-[size=sm]:w-[24px]",
        className
      )}
      {...props}
    >
      <SwitchThumb className="pointer-events-none block rounded-full bg-foreground transition-transform duration-150 ease-out-strong group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3 data-checked:translate-x-[calc(100%-2px)] data-checked:bg-primary-foreground" />
    </SwitchPrimitive>
  )
}

export { Switch }
