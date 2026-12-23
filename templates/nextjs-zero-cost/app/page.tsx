import { withAuth } from "@workos-inc/authkit-nextjs";
import { InstantSearch } from "@/components/InstantSearch";
import { ZeroCostUploader } from "@/components/ZeroCostUploader";
import { SignOutButton } from "@/components/SignOutButton";

/**
 * Home page: shows the session via AuthKit's server-side `withAuth`, the
 * @ftd/sdk uploader (browser WebP compression + direct R2/B2 upload) and the
 * client-side instant search over a static index (zero DB egress).
 */
// the page reads the AuthKit session: render it per-request (and keep
// `next build` working without session env vars)
export const dynamic = "force-dynamic";

export default async function HomePage() {
  const { user } = await withAuth();

  return (
    <main className="mx-auto max-w-3xl px-4 py-12">
      <header className="mb-10 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">My zero-cost app</h1>
          <p className="mt-1 text-sm text-zinc-500">Next.js + WorkOS AuthKit + @ftd/sdk - free tiers only.</p>
        </div>
        {user ? (
          <SignOutButton email={user.email} />
        ) : (
          <a href="/signin" className="rounded-md bg-zinc-900 px-3.5 py-2 text-sm font-medium text-white">
            Sign in
          </a>
        )}
      </header>

      <section className="mb-10">
        <h2 className="mb-2 text-base font-semibold">Upload an image</h2>
        <ZeroCostUploader />
      </section>

      <section>
        <h2 className="mb-2 text-base font-semibold">Search</h2>
        <InstantSearch />
      </section>
    </main>
  );
}
