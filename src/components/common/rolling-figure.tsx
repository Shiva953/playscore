"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * A live figure whose digits roll to their new value like a scoreboard, column by column from the right
 * (the odometer idea from Bencho's Rolling counter, MIT, bencho.dev). It also tints toward the side of the
 * move for 900ms, like `LiveFigure`. Used for the one price a screen is about, not for every number.
 *
 * Each digit is a strip of 0–9 behind a one-line window; the strip slides with a CSS transition (transform
 * only), the ones column first and each column to its left 28ms later, so a change reads as a carry.
 * Columns are keyed from the right, so the units stay put when the number grows a digit.
 * Reduced motion: no slide, the digits change in place (the tint is colour only and stays).
 */
export function RollingFigure({ value, format, className, flash = true }: { value: number; format: (n: number) => string; className?: string; flash?: boolean }) {
  const text = format(value);
  const prev = useRef(value);
  const [dir, setDir] = useState<"up" | "down" | null>(null);
  const [key, setKey] = useState(0);
  useEffect(() => {
    const from = prev.current;
    prev.current = value;
    if (from === value || !flash) return;
    setDir(value > from ? "up" : "down");
    setKey((k) => k + 1);
  }, [value, flash]);

  const chars = [...text];
  return (
    <span className={cn("fig roll", className)} aria-label={text} role="text">
      {/* The tint restarts by alternating two identical animations (a remount would cut the roll short). */}
      <span aria-hidden="true" className={cn("roll-row", dir && `flash-${dir}${key % 2 ? "" : "-b"}`)}>
        {chars.map((ch, i) => {
          const fromRight = chars.length - 1 - i;
          if (ch < "0" || ch > "9") {
            return (
              <span key={`s${fromRight}`} className="roll-sym">
                {ch}
              </span>
            );
          }
          return (
            <span key={`d${fromRight}`} className="roll-col">
              {/* Transform and delay sit on the strip itself (a variable on the parent would restyle every child). */}
              <span className="roll-strip" style={{ transform: `translateY(${-Number(ch) * 10}%)`, transitionDelay: `${fromRight * 28}ms` }}>
                {DIGITS.map((d) => (
                  <span key={d}>{d}</span>
                ))}
              </span>
              {/* Sizes the column: the widest digit, invisible. */}
              <span className="roll-size">0</span>
            </span>
          );
        })}
      </span>
    </span>
  );
}

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
