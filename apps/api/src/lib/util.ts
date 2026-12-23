/** Small helpers shared by the API routes. */

export function newId(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 21);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export class BadRequestError extends Error {
  code = "BAD_REQUEST";
}

export function parseOrThrow<T>(schema: { safeParse: (input: unknown) => { success: boolean; data?: T } }, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const detail =
      "issues" in result && Array.isArray(result.issues) && result.issues[0]
        ? `${result.issues[0].path.join(".") || "body"}: ${result.issues[0].message}`
        : "invalid request body";
    throw new BadRequestError(detail);
  }
  return result.data as T;
}

/** A required path parameter, e.g. `reqParam(c, "id")`; missing ones are a bad request. */
export function reqParam(c: { req: { param(name: string): string | undefined } }, name: string): string {
  const value = c.req.param(name);
  if (value === undefined || value === "") throw new BadRequestError(`missing path parameter: ${name}`);
  return value;
}

export function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86400_000).toISOString();
}

export function hoursAgoIso(hours: number): string {
  return new Date(Date.now() - hours * 3600_000).toISOString();
}
