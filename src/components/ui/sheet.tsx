"use client"

import * as React from "react"
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from "@ui-sdk/react/drawer"
import { XIcon } from "lucide-react"
import { cn, withClass } from "@/lib/utils"
import { Button } from "@/components/ui/button"

/** An edge drawer. It slides, swipes away and dims the page itself, so nothing here sets translate or opacity. */
function Sheet({
  side = "right",
  ...props
}: React.ComponentProps<typeof Drawer>) {
  return <Drawer side={side} preventEdgeSwipe={side === "left" || side === "right"} {...props} />
}

function SheetContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: Omit<React.ComponentProps<typeof DrawerContent>, "children"> & { children?: React.ReactNode; showCloseButton?: boolean }) {
  return (
    <>
      <DrawerBackdrop className="fixed inset-0 bg-black/35" />
      <DrawerContent
        className={withClass(
          "relative flex flex-col gap-4 border-edge glass-overlay text-sm text-ink shadow-[0_24px_64px_rgba(0,0,0,0.6)] outline-none data-[side=bottom]:max-h-[85dvh] data-[side=bottom]:w-full data-[side=bottom]:border-t data-[side=left]:h-full data-[side=left]:w-3/4 data-[side=left]:border-r data-[side=right]:h-full data-[side=right]:w-3/4 data-[side=right]:border-l data-[side=left]:sm:max-w-sm data-[side=right]:sm:max-w-sm",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DrawerClose
            render={<Button variant="ghost" size="icon-sm" className="absolute top-3 right-3" />}
            aria-label="Close"
          >
            <XIcon aria-hidden />
          </DrawerClose>
        )}
      </DrawerContent>
    </>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="sheet-header" className={cn("flex flex-col gap-0.5 p-4", className)} {...props} />
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof DrawerTitle>) {
  return <DrawerTitle className={withClass("font-heading text-base font-medium text-ink", className)} {...props} />
}

function SheetDescription({ className, ...props }: React.ComponentProps<typeof DrawerDescription>) {
  return <DrawerDescription className={withClass("text-sm text-soft", className)} {...props} />
}

export { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription }
