"use client"

import * as React from "react"
import {
  Menu,
  MenuContent as MenuContentPrimitive,
  MenuItem as MenuItemPrimitive,
  MenuSeparator as MenuSeparatorPrimitive,
  MenuTrigger,
} from "@ui-sdk/react/menu"
import { withClass } from "@/lib/utils"

function MenuContent({ className, sideOffset = 6, ...props }: React.ComponentProps<typeof MenuContentPrimitive>) {
  return (
    <MenuContentPrimitive
      sideOffset={sideOffset}
      className={withClass(
        "max-h-(--available-height) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-2xl border border-edge glass-overlay p-1 text-ink shadow-[0_16px_48px_rgba(0,0,0,0.55)] outline-none transition-[opacity,scale] duration-100 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 motion-reduce:transition-opacity",
        className
      )}
      {...props}
    />
  )
}

function MenuItem({ className, ...props }: React.ComponentProps<typeof MenuItemPrimitive>) {
  return (
    <MenuItemPrimitive
      className={withClass(
        "relative flex cursor-pointer items-center gap-1.5 rounded-xl px-2.5 py-2 text-sm outline-hidden select-none data-highlighted:bg-raised data-highlighted:text-ink data-disabled:pointer-events-none data-disabled:opacity-50 data-destructive:text-down [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    />
  )
}

function MenuSeparator({ className, ...props }: React.ComponentProps<typeof MenuSeparatorPrimitive>) {
  return <MenuSeparatorPrimitive className={withClass("-mx-1 my-1 h-px bg-rule", className)} {...props} />
}

export { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger }
