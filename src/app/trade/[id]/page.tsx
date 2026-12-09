import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PLAYERS, PLAYERS_BY_ID } from "@score/core";

export function generateStaticParams() {
  return PLAYERS.map((p) => ({ id: p.id }));
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const p = PLAYERS_BY_ID[id];
  return { title: p ? `Trade $${p.ticker}` : "Trade" };
}

/** The terminal itself is drawn by the /trade layout (TerminalHost), so it survives switching players. */
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!PLAYERS_BY_ID[id]) notFound();
  return null;
}
