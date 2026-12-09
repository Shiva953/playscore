"use client";

import { useParams } from "next/navigation";
import { PLAYERS_BY_ID } from "@score/core";
import { TradeTerminal } from "./terminal";

/**
 * Mounted from the /trade layout, so switching players (a new [id] segment) keeps the terminal on screen:
 * the chart, the dock tab, the list's scroll and filters stay, the last player shows until the next has
 * loaded, and the price rolls from one to the other. An unknown id renders nothing (the page shows 404).
 */
export function TerminalHost() {
  const { id } = useParams<{ id?: string }>();
  if (!id || !PLAYERS_BY_ID[id]) return null;
  return <TradeTerminal id={id} />;
}
