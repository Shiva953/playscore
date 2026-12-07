"use client"

import * as React from "react"
import { Checkbox as CheckboxPrimitive, CheckboxIndicator } from "@ui-sdk/react/checkbox"
import { CheckIcon } from "lucide-react"
import { withClass } from "@/lib/utils"

function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive>) {
  return (
    <CheckboxPrimitive
      className={withClass(
        "peer relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-control transition-colors outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ink data-disabled:cursor-not-allowed data-disabled:opacity-50 aria-invalid:border-down data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground",
        className
      )}
      {...props}
    >
      <CheckboxIndicator className="grid place-content-center text-current [&>svg]:size-3.5">
        <CheckIcon aria-hidden />
      </CheckboxIndicator>
    </CheckboxPrimitive>
  )
}

export { Checkbox }
