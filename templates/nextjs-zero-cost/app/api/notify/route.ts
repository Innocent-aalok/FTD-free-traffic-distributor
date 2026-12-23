import { createFtdClient } from "ftd-sdk";
import { withAuth } from "@workos-inc/authkit-nextjs";
import { NextResponse } from "next/server";

/**
 * Transactional email through the FTD hub's fallback pool
 * (Resend -> Brevo -> Mailjet, automatic failover, free daily quotas).
 *
 * Uses a SERVER-ONLY app key with the `email:send` scope (FTD_APP_KEY_EMAIL)
 * - the browser never sees it. Requires a signed-in session.
 */
export async function POST(request: Request) {
  const { user } = await withAuth({ ensureSignedIn: true });

  const body = (await request.json().catch(() => null)) as { to?: string; subject?: string; text?: string } | null;
  if (!body?.to || !body?.subject) {
    return NextResponse.json({ ok: false, error: "to and subject are required" }, { status: 400 });
  }

  const ftd = createFtdClient({
    hubUrl: process.env.NEXT_PUBLIC_FTD_HUB_URL!,
    apiKey: process.env.FTD_APP_KEY_EMAIL!,
  });
  const result = await ftd.sendEmail({
    from: process.env.FTD_EMAIL_FROM ?? "noreply@example.com",
    to: body.to,
    subject: body.subject,
    text: body.text ?? `Hello ${user?.email ?? "there"}, this message was delivered through the FTD email pool.`,
  });

  return NextResponse.json({ ok: true, data: result });
}
