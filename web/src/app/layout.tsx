import type { Metadata, Viewport } from "next";
import { Geist_Mono } from "next/font/google";
import "./globals.css";

const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Lastcall: liquidations that can't be late",
  description:
    "An on-chain liquidation book for perps on Solana. Positions are stored sorted by liquidation price, so when the price moves the next liquidation is the first key in the tree: a keeper reads it straight from the accounts, with no indexer, and the program checks the price before it pays. Built on the open-source Torna B+ tree index.",
};
export const viewport: Viewport = { themeColor: "#000000", colorScheme: "dark" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${geistMono.variable} h-full antialiased`}>
      <head>
        <link rel="preconnect" href="https://api.fontshare.com" />
        <link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=clash-grotesk@400,500,600,700&display=swap" />
      </head>
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
