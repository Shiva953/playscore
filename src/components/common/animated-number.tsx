"use client";

import { animate, useMotionValue, useReducedMotion, type MotionValue } from "motion/react";
import { useEffect, useRef, useState } from "react";

/**
 * How a live figure travels to its new value (better-motion: springs take a duration and no bounce; apple-design:
 * start from the value on screen, keep the velocity when retargeted). A trade that lands mid-glide redirects the
 * figure from where it is, with no jump back and no queue. Half a second: long enough to read the direction,
 * short enough that the next trade rarely finds it still moving.
 */
export const VALUE_SPRING = { type: "spring", duration: 0.5, bounce: 0 } as const;

/**
 * A number that springs to each new value. Returns a motion value the caller paints from, so a figure that changes
 * on every trade never re-renders React per frame. Under reduced motion it jumps (the colour flash still says it moved).
 */
export function useSpringNumber(value: number): MotionValue<number> {
  const mv = useMotionValue(value);
  const reduce = useReducedMotion();
  useEffect(() => {
    if (reduce || !Number.isFinite(value)) {
      mv.jump(value);
      return;
    }
    const c = animate(mv, value, VALUE_SPRING);
    return () => c.stop();
  }, [value, reduce, mv]);
  return mv;
}

/**
 * The text of a springing number. React renders the first value once; after that each frame writes the formatted
 * value straight into the node (so React never overwrites a value mid-glide with the target).
 */
export function AnimatedNumber({ value, format, className }: { value: number; format: (n: number) => string; className?: string }) {
  const mv = useSpringNumber(value);
  const ref = useRef<HTMLSpanElement>(null);
  const fmt = useRef(format);
  const [first] = useState(() => format(value));
  useEffect(() => {
    fmt.current = format;
    if (ref.current) ref.current.textContent = format(mv.get());
  }, [format, mv]);
  useEffect(
    () =>
      mv.on("change", (v) => {
        if (ref.current) ref.current.textContent = fmt.current(v);
      }),
    [mv]
  );
  return (
    <span ref={ref} className={className}>
      {first}
    </span>
  );
}
