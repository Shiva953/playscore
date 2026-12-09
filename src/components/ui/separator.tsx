import * as React from "react"
import { Separator as SeparatorPrimitive } from "@ui-sdk/react/separator"
import { withClass } from "@/lib/utils"

function Separator({ className, decorative = true, ...props }: React.ComponentProps<typeof SeparatorPrimitive>) {
  return (
    <SeparatorPrimitive
      decorative={decorative}
      className={withClass(
        "shrink-0 bg-rule data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch",
        className
      )}
      {...props}
    />
  )
}

export { Separator }
