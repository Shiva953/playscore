"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BookOpen, ChartCandlestick, Rocket, Trophy, Wallet } from "lucide-react";
import { cn } from "@/lib/utils";

const TABS = [
  { href: "/launch", label: "Launch", icon: Rocket, match: "/launch" },
  { href: "/trade", label: "Trade", icon: ChartCandlestick, match: "/trade" },
  { href: "/matchday", label: "Matchday", icon: Trophy, match: "/matchday" },
  { href: "/portfolio", label: "Portfolio", icon: Wallet, match: "/portfolio" },
  { href: "/docs/stats", label: "Docs", icon: BookOpen, match: "/docs" },
];

/** Phone navigation: five destinations, active by brightness alone (hidden ≥ md). */
export function BottomTabBar() {
  const path = usePathname();
  return (
    <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-40 glass-bar pb-[env(safe-area-inset-bottom)] shadow-[0_-1px_0_var(--rule)] md:hidden">
      <ul className="grid grid-cols-[repeat(5,minmax(0,1fr))]">
        {TABS.map((t) => {
          const active = path.startsWith(t.match) || (t.match === "/trade" && path.startsWith("/player"));
          const Icon = t.icon;
          return (
            <li key={t.href}>
              <Link
                href={t.href}
                aria-current={active ? "page" : undefined}
                className={cn("flex h-14 flex-col items-center justify-center gap-1 text-[0.78125rem] font-medium transition-colors duration-150", active ? "text-ink" : "text-faint")}
              >
                <Icon className="size-5" strokeWidth={1.75} aria-hidden="true" />
                {t.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
