import { authkitMiddleware } from "@workos-inc/authkit-nextjs";

/**
 * AuthKit session middleware (WorkOS, 1,000,000 MAUs free).
 *
 * The middleware refreshes sealed sessions, and automatically handles the
 * AuthKit callback at NEXT_PUBLIC_WORKOS_REDIRECT_URI. Public pages stay
 * public - gate pages individually with `withAuth({ ensureSignedIn: true })`.
 *
 * The matcher excludes Next.js internals and static files; a plain catch-all
 * would intercept static assets (and break Tailwind v4 styling).
 */
export default authkitMiddleware();

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|search-index.json).*)"],
};
