"use client";

import type { ReactNode } from "react";
import { toast, type MomentData } from "@/components/ui/toast";

/**
 * A moment that is about you: your player scored, your order filled, your player bonded. Same surface as
 * every toast (raised, floating), with the player's kit and one figure, and a link to where it matters.
 */
export function momentToast({
  playerId,
  title,
  body,
  figure,
  tone = "up",
  href,
}: {
  playerId: string;
  title: string;
  body?: ReactNode;
  figure?: string;
  tone?: "up" | "down" | "ink";
  href?: string;
}) {
  const data: MomentData = { kind: "moment", playerId, figure, tone, href };
  toast({ title, description: body, data, duration: 6_000 });
}
