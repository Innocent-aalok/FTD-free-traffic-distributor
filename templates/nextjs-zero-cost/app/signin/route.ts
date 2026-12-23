import { getSignInUrl } from "@workos-inc/authkit-nextjs";
import { NextResponse } from "next/server";

/** Starts the AuthKit sign-in flow (also set as the Initiate Login URI). */
export async function GET() {
  return NextResponse.redirect(await getSignInUrl());
}
