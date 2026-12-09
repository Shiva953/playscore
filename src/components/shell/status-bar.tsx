"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Volume2, VolumeX } from "lucide-react";
import { useLink, useUi } from "@/lib/protocol/react/ui-store";
import { useNow } from "@/lib/protocol/react/hooks";
import { play } from "@/lib/sounds";
import { cn } from "@/lib/utils";

/**
 * The terminal's bottom line (ordr, JTX, gmgn all keep one): whether the live stream is up and how fresh
 * it is, the network, the keys on the trade screen, the sound switch, and the legal links. Desktop only;
 * phones have the tab bar there.
 */
export function StatusBar() {
  const path = usePathname();
  const online = useLink((s) => s.online);
  const last = useLink((s) => s.lastEventAt);
  const now = useNow();
  const sound = useUi((s) => s.sound);
  const setSound = useUi((s) => s.setSound);
  const trade = path?.startsWith("/trade");
  const age = last && now ? Math.max(0, Math.round((now - last) / 1000)) : null;

  return (
    <section
      aria-label="Status"
      className="sticky bottom-0 z-30 hidden h-8 shrink-0 items-center gap-4 border-t border-rule glass-bar px-4 text-[0.78125rem] text-faint lg:flex"
    >
      <span
        className="flex items-center gap-1.5"
        role="status"
        aria-live="polite"
      >
        <span
          className={cn("size-1.5 rounded-full", online ? "bg-up" : "bg-down")}
          aria-hidden="true"
        />
        <span className={online ? "text-soft" : "text-down"}>
          {online ? "Connected" : "Reconnecting"}
        </span>
      </span>
      {online && age !== null ? (
        <span className="fig">
          {age < 2
            ? "updated just now"
            : `updated ${age < 60 ? `${age}s` : `${Math.floor(age / 60)}m`} ago`}
        </span>
      ) : null}
      <span>Devnet</span>

      <span className="ml-auto flex items-center gap-4">
        {trade ? (
          <span
            className="flex items-center gap-3"
            aria-label="Keyboard shortcuts"
          >
            <Keys k={["↑", "↓"]} label="players" />
            <Keys k={["B"]} label="buy" />
            <Keys k={["S"]} label="sell" />
            <Keys k={["↵"]} label="send" />
          </span>
        ) : null}
        <button
          type="button"
          // The name carries the word on the button ("Sound" / "Muted") and the state, so it reads the same as it looks.
          aria-label={sound ? "Sound on" : "Sound muted"}
          title={sound ? "Sounds on: fills, payouts and alerts" : "Sounds off"}
          onClick={() => {
            setSound(!sound);
            // Answer the switch with the sound it turns on, so the volume is known before a real fill.
            if (!sound) requestAnimationFrame(() => play("fill", 0.7));
          }}
          className="flex h-6 items-center gap-1.5 rounded px-1.5 text-soft transition-colors duration-150 hover:bg-white/[0.04] hover:text-ink"
        >
          {sound ? (
            <Volume2 className="size-3.5" aria-hidden="true" />
          ) : (
            <VolumeX className="size-3.5" aria-hidden="true" />
          )}
          {sound ? "Sound" : "Muted"}
        </button>
        <Link href="/docs/stats" className="text-soft hover:text-ink">
          Docs
        </Link>
        <Link href="/terms" className="text-soft hover:text-ink">
          Terms
        </Link>
      </span>
    </section>
  );
}

function Keys({ k, label }: { k: string[]; label: string }) {
  return (
    <span className="flex items-center gap-1">
      {k.map((x) => (
        <kbd
          key={x}
          className="inline-flex h-5 min-w-5 items-center justify-center rounded-[3px] border border-control px-1 font-sans text-[0.75rem] leading-none text-soft"
        >
          {x}
        </kbd>
      ))}
      <span>{label}</span>
    </span>
  );
}
