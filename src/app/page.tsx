import type { Metadata } from "next";
import { Archivo, Big_Shoulders, Onest } from "next/font/google";
import { LandingPage } from "@/components/landing/landing-page";
import { cn } from "@/lib/utils";

// Homepage-only faces, loaded here so the app never fetches them:
// - Onest for words and headlines: a geometric sans at medium weight with tight tracking, the register of fomo
//   (Aeonik), Phantom and Zora. The condensed poster face it replaced read as cartoonish.
// - Big Shoulders for figures, the scoreboard and shirt numbers (its optical-size axis gives the Display cut).
// - Archivo, condensed through its width axis, only for names printed on the pitch's shirts, as kit lettering is.
const words = Onest({ subsets: ["latin"], variable: "--font-home" });
const figures = Big_Shoulders({ subsets: ["latin"], axes: ["opsz"], variable: "--font-home-fig" });
const kit = Archivo({ subsets: ["latin"], axes: ["wdth"], variable: "--font-home-kit" });

const description = "Every player launches at $0.00039. Hold them through matchday, and the best at each position share the pot in USDC.";

export const metadata: Metadata = {
  title: { absolute: "score: buy footballers early, get paid when they top the board" },
  description,
  alternates: { canonical: "/" },
  openGraph: { type: "website", url: "/", siteName: "score", title: "Buy footballers early. Get paid when they top the board.", description },
  twitter: { card: "summary_large_image", title: "Buy footballers early. Get paid when they top the board.", description },
};

export default function Home() {
  return (
    <div data-fullbleed className={cn(words.variable, figures.variable, kit.variable)}>
      <LandingPage />
    </div>
  );
}
