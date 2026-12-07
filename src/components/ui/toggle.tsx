"use client";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Toggle as TogglePrimitive, ToggleGroup as ToggleGroupPrimitive } from "@ui-sdk/react/toggle";
import { withClass } from "@/lib/utils";

const toggleVariants = cva(
  "group/toggle inline-flex items-center justify-center gap-1 rounded-full text-[0.90625rem] font-medium whitespace-nowrap text-soft transition-[color,background-color] duration-150 hover:text-ink aria-disabled:pointer-events-none aria-disabled:opacity-40 disabled:pointer-events-none disabled:opacity-40 aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-ink/25 aria-pressed:text-ink [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        outline: "border border-control bg-transparent hover:bg-muted",
      },
      size: {
        default: "h-8 min-w-8 px-2.5",
        sm: "h-7 min-w-7 rounded-full px-2.5 text-[0.8rem] [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 min-w-9 px-2.5",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  }
);

function Toggle({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<typeof TogglePrimitive> & VariantProps<typeof toggleVariants>) {
  return <TogglePrimitive className={withClass(toggleVariants({ variant, size }), className)} {...props} />;
}

/** Pressed buttons sharing one tab stop; arrow keys move between them. */
function ToggleGroup({ className, ...props }: React.ComponentProps<typeof ToggleGroupPrimitive<string>>) {
  return <ToggleGroupPrimitive<string> className={withClass("flex w-fit items-center", className)} {...props} />;
}

export { Toggle, ToggleGroup, toggleVariants };
