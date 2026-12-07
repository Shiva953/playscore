import type { ReactNode } from "react";
import { TerminalHost } from "@/components/trade/terminal-host";

/** The terminal lives here, not in the [id] page, so it stays mounted while you switch players. */
export default function TradeLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <TerminalHost />
      {children}
    </>
  );
}
