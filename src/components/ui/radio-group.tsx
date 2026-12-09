"use client"

import * as React from "react"
import { Radio, RadioGroup as RadioGroupPrimitive, RadioIndicator } from "@ui-sdk/react/radio"
import { withClass } from "@/lib/utils"

function RadioGroup({
  className,
  onValueChange,
  ...props
}: Omit<React.ComponentProps<typeof RadioGroupPrimitive<string>>, "onValueChange"> & {
  onValueChange?: (value: string) => void
}) {
  return (
    <RadioGroupPrimitive<string>
      className={withClass("grid w-full gap-2", className)}
      onValueChange={onValueChange ? (v) => v !== null && onValueChange(v) : undefined}
      {...props}
    />
  )
}

function RadioGroupItem({ className, ...props }: React.ComponentProps<typeof Radio>) {
  return (
    <Radio
      className={withClass(
        "peer relative flex aspect-square size-4 shrink-0 items-center justify-center rounded-full border border-control outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ink data-disabled:cursor-not-allowed data-disabled:opacity-50 data-checked:border-primary data-checked:bg-primary",
        className
      )}
      {...props}
    >
      <RadioIndicator className="size-2 rounded-full bg-primary-foreground" />
    </Radio>
  )
}

export { RadioGroup, RadioGroupItem }
