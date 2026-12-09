"use client";

import * as React from "react";
import {
  SegmentedControl as SegmentedControlPrimitive,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { withClass } from "@/lib/utils";

/**
 * One choice out of a few, all visible: chart ranges, order type, quick-buy amounts, filters. Radios underneath
 * (arrow keys move, one tab stop). `onValueChange` only reports a value; there is always one checked.
 */
function Segmented<T extends string>({
  className,
  onValueChange,
  ...props
}: Omit<React.ComponentProps<typeof SegmentedControlPrimitive<T>>, "onValueChange"> & {
  onValueChange?: (value: T) => void;
}) {
  return (
    <SegmentedControlPrimitive<T>
      className={withClass("flex w-fit items-center", className)}
      onValueChange={onValueChange ? (v) => v !== null && onValueChange(v) : undefined}
      {...props}
    />
  );
}

/** Unchecked: soft text. Checked: ink, plus whatever the call site adds (a ring, a tint, an underline). */
const segmentClass =
  "inline-flex items-center justify-center gap-1 whitespace-nowrap text-soft transition-[color,background-color,box-shadow,border-color] duration-150 ease-out-strong hover:text-ink data-disabled:pointer-events-none data-disabled:opacity-40 aria-checked:text-ink";

function Segment({ className, ...props }: React.ComponentProps<typeof SegmentedControlItem>) {
  return <SegmentedControlItem className={withClass(segmentClass, className)} {...props} />;
}

export { Segmented, Segment, segmentClass };
