import { handleAuth } from "@workos-inc/authkit-nextjs";

/** AuthKit callback route - must match NEXT_PUBLIC_WORKOS_REDIRECT_URI. */
export const GET = handleAuth();
