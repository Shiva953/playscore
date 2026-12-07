"use client";

import { ThemeProvider } from "next-themes";
import type { PropsWithChildren } from "react";
import { ChromeGate } from "@/components/shell/chrome-gate";
import { Toaster } from "@/components/ui/toast";
import { ProtocolProvider } from "@/lib/protocol/react/provider";
import { AuthProvider } from "@/lib/auth/auth-provider";

export function Providers({ children }: PropsWithChildren) {
  return (
    <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
      <ProtocolProvider>
        <AuthProvider>
          {children}
          <ChromeGate>
            <Toaster />
          </ChromeGate>
        </AuthProvider>
      </ProtocolProvider>
    </ThemeProvider>
  );
}
