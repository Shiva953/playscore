export const DOC_SECTIONS = [
  { slug: "how-it-works", title: "How score works", summary: "Launch, trade and payday: the three steps every player goes through." },
  { slug: "stats", title: "Stats", summary: "Live protocol stats for this demo session." },
  { slug: "scoring", title: "Scoring", summary: "How each player is scored by position, and the competition coefficients." },
  { slug: "boards", title: "Boards & payouts", summary: "The position boards, and how each board's pot is paid out." },
  { slug: "fees", title: "Fees & curve", summary: "The bonding curve, the price at bonding, and what trades cost." },
  { slug: "dividends", title: "Dividends & supply", summary: "Supply per player, and taking payouts in USDC or in tokens with a 10% bonus." },
  { slug: "liquidity", title: "Liquidity", summary: "Adding to a player's pool and earning a share of its trading fees." },
  { slug: "governance", title: "Governance", summary: "The launch schedule, and how holders will vote on new players." },
] as const;

export type DocSlug = (typeof DOC_SECTIONS)[number]["slug"];
