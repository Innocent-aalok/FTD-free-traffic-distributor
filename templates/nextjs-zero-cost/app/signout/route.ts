import { signOut } from "@workos-inc/authkit-nextjs";
import { NextResponse } from "next/server";

/** Ends the AuthKit session and redirects home. */
export async function GET() {
  return await signOut({ returnTo: new URL("/", process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI ?? "http://localhost:3000").toString() });
}
