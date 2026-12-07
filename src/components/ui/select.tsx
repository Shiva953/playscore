"use client"

import * as React from "react"
import {
  Select as SelectPrimitive,
  SelectContent as SelectContentPrimitive,
  SelectItem as SelectItemPrimitive,
  SelectItemIndicator,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue,
} from "@ui-sdk/react/select"
import { CheckIcon, ChevronDownIcon } from "lucide-react"
import { withClass } from "@/lib/utils"

function Select({
  onValueChange,
  ...props
}: Omit<React.ComponentProps<typeof SelectPrimitive<string>>, "onValueChange" | "multiple" | "value" | "defaultValue"> & {
  value?: string | null
  defaultValue?: string | null
  onValueChange?: (value: string) => void
}) {
  return (
    <SelectPrimitive<string>
      multiple={false}
      onValueChange={onValueChange ? (v: string | null) => v !== null && onValueChange(v) : undefined}
      {...props}
    />
  )
}

function SelectTrigger({
  className,
  size = "default",
  children,
  ...props
}: Omit<React.ComponentProps<typeof SelectTriggerPrimitive>, "children"> & { children?: React.ReactNode; size?: "sm" | "default" }) {
  return (
    <SelectTriggerPrimitive
      data-size={size}
      className={withClass(
        "flex w-fit items-center justify-between gap-1.5 rounded-full border border-control bg-transparent py-2 pr-3 pl-4 text-[0.90625rem] whitespace-nowrap transition-colors outline-none select-none hover:bg-white/[0.04] focus-visible:border-ink data-disabled:cursor-not-allowed data-disabled:opacity-50 aria-invalid:border-down data-placeholder:text-soft data-[size=default]:h-8 data-[size=sm]:h-7 *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <ChevronDownIcon aria-hidden className="size-4 text-soft" />
    </SelectTriggerPrimitive>
  )
}

function SelectContent({ className, sideOffset = 4, ...props }: React.ComponentProps<typeof SelectContentPrimitive>) {
  return (
    <SelectContentPrimitive
      sideOffset={sideOffset}
      className={withClass(
        "max-h-(--available-height) min-w-[max(9rem,var(--anchor-width))] origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-2xl border border-edge glass-overlay p-1 text-ink shadow-[0_16px_48px_rgba(0,0,0,0.55)] transition-[opacity,scale] duration-100 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 motion-reduce:transition-opacity",
        className
      )}
      {...props}
    />
  )
}

function SelectItem({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof SelectItemPrimitive>, "children"> & { children?: React.ReactNode }) {
  return (
    <SelectItemPrimitive
      className={withClass(
        "relative flex w-full cursor-default items-center gap-1.5 rounded-xl py-2 pr-8 pl-2.5 text-[0.90625rem] outline-hidden select-none data-highlighted:bg-raised data-highlighted:text-ink data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <SelectItemIndicator className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
        <CheckIcon aria-hidden />
      </SelectItemIndicator>
    </SelectItemPrimitive>
  )
}

export { Select, SelectContent, SelectItem, SelectTrigger, SelectValue }
