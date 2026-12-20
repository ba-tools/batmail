"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** A static site can't redirect on the server: the browser moves on at once. */
export function RedirectTo({ href }: { href: string }) {
  const router = useRouter();
  useEffect(() => router.replace(href), [href, router]);
  return null;
}
