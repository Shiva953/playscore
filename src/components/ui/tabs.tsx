"use client";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import {
  Tabs as TabsPrimitive,
  TabsList as TabsListPrimitive,
  TabsPanel,
  TabsTab,
} from "@ui-sdk/react/tabs";
import { withClass } from "@/lib/utils";

/**
 * Two kinds:
 * - `line` (default): text tabs; inactive soft grey, active ink. No accent, no pill.
 * - `segmented`: a surface-toned track with the active segment one lightness step up (Buy/Sell, ranges).
 */
function Tabs({
  className,
  onValueChange,
  ...props
}: Omit<React.ComponentProps<typeof TabsPrimitive<string>>, "onValueChange"> & {
  onValueChange?: (value: string) => void;
}) {
  return (
    <TabsPrimitive<string>
      className={withClass("group/tabs flex gap-3 data-horizontal:flex-col", className)}
      onValueChange={onValueChange ? (v) => v !== null && onValueChange(v) : undefined}
      {...props}
    />
  );
}

const tabsListVariants = cva("group/tabs-list inline-flex w-fit items-center", {
  variants: {
    variant: {
      line: "h-9 gap-5",
      segmented: "h-10 gap-0 rounded-full glass p-1 ring-1 ring-edge ring-inset",
    },
  },
  defaultVariants: { variant: "line" },
});

function TabsList({
  className,
  variant = "line",
  ...props
}: React.ComponentProps<typeof TabsListPrimitive> & VariantProps<typeof tabsListVariants>) {
  return (
    <TabsListPrimitive
      data-variant={variant}
      className={withClass(tabsListVariants({ variant }), className)}
      {...props}
    />
  );
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsTab>) {
  return (
    <TabsTab
      className={withClass(
        "relative inline-flex h-full items-center justify-center gap-1.5 text-[0.90625rem] font-medium whitespace-nowrap text-soft transition-[color,background-color] duration-150 ease-out-strong hover:text-ink aria-disabled:pointer-events-none aria-disabled:opacity-40 aria-selected:text-ink [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 group-data-[variant=segmented]/tabs-list:flex-1 group-data-[variant=segmented]/tabs-list:rounded-full group-data-[variant=segmented]/tabs-list:px-4 group-data-[variant=segmented]/tabs-list:aria-selected:ring-1 group-data-[variant=segmented]/tabs-list:aria-selected:ring-inset group-data-[variant=segmented]/tabs-list:aria-selected:ring-ink/25",
        className
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPanel>) {
  return (
    <TabsPanel
      className={withClass(
        "flex-1 text-[0.90625rem] outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring/50",
        className
      )}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants };
