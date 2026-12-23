import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "FTD zero-cost app",
  description: "Next.js on free tiers: WorkOS AuthKit, @ftd/sdk uploads, client-side search.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-white text-zinc-900 antialiased">{children}</body>
    </html>
  );
}
