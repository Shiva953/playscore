"use client";

import { useEffect, useRef, useState } from "react";
import { formatUsd } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useSpringNumber } from "./animated-number";

const split = (v: number, decimals: 0 | 2) => {
  const [whole, cents] = formatUsd(v, { decimals }).split(".");
  return { whole: whole!, cents };
};

/**
 * A headline amount with quieter cents ("$1,640" bright, ".05" dimmer), the way pump.fun and Robinhood set the
 * figure a screen is about. It springs to each new value from the one on screen (a pool that grows by a trade
 * counts up to it). The whole part carries the size; the cents sit at 0.6 of it in the soft tone.
 */
export function Money({ value, className, centsClassName, decimals = 2 }: { value: number; className?: string; centsClassName?: string; decimals?: 0 | 2 }) {
  const mv = useSpringNumber(value);
  const whole = useRef<HTMLSpanElement>(null);
  const cents = useRef<HTMLSpanElement>(null);
  const [first] = useState(() => split(value, decimals));
  useEffect(
    () =>
      mv.on("change", (v) => {
        const s = split(v, decimals);
        if (whole.current) whole.current.textContent = s.whole;
        if (cents.current && s.cents !== undefined) cents.current.textContent = `.${s.cents}`;
      }),
    [mv, decimals]
  );
  return (
    <span className={cn("fig fig-prop inline-flex items-baseline leading-none", className)} role="text" aria-label={formatUsd(value, { decimals })}>
      <span ref={whole} aria-hidden="true">
        {first.whole}
      </span>
      {first.cents !== undefined ? (
        <span ref={cents} aria-hidden="true" className={cn("text-[0.6em] text-soft", centsClassName)}>
          .{first.cents}
        </span>
      ) : null}
    </span>
  );
}
