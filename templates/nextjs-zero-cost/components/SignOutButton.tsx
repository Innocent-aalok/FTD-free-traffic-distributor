"use client";

import { signOut } from "@workos-inc/authkit-nextjs";

/** Calls the /signout route handler (AuthKit ends the sealed session). */
export function SignOutButton({ email }: { email: string }) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-sm text-zinc-500">{email}</span>
      <a href="/signout" className="rounded-md border border-zinc-300 px-3 py-2 text-sm font-medium hover:bg-zinc-50">
        Sign out
      </a>
    </div>
  );
}

// signOut() is also exported for server-side use; kept here to document that
// the button simply links to the route handler.
void signOut;
