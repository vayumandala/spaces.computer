import type { Metadata } from "next";
import { Desktop } from "@/components/desktop";

export const metadata: Metadata = { alternates: { canonical: "/" } };

export default function Home() {
  return <Desktop />;
}
