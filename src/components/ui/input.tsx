import * as React from "react"
import { Input as InputPrimitive } from "@ui-sdk/react/input"
import { withClass } from "@/lib/utils"

/** Inset field: darker than the card it sits on, 1px control edge, white focus edge. */
function Input({ className, ...props }: React.ComponentProps<typeof InputPrimitive>) {
  return (
    <InputPrimitive
      className={withClass(
        "h-10 w-full min-w-0 rounded-md border border-control bg-ground px-3 text-base text-ink sm:text-[0.9375rem] transition-[border-color] duration-150 outline-none placeholder:text-faint focus-visible:border-ink focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 aria-invalid:border-down",
        className
      )}
      {...props}
    />
  )
}

export { Input }
