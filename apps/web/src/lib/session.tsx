import { createContext, useCallback, useContext, useEffect, useState } from "react";

/**
 * Minimal API client with admin-key session storage.
 * The key is kept in localStorage only (single-tenant self-hosted tool);
 * every request sends it as X-Admin-Key.
 */

const KEY_STORAGE = "ftd-admin-key";

export interface ApiResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
  code?: string;
}

export class ApiClient {
  constructor(private adminKey: string) {}

  private headers(): Record<string, string> {
    return { "X-Admin-Key": this.adminKey, "content-type": "application/json" };
  }

  async request<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
    try {
      const res = await fetch(`/api${path}`, {
        ...init,
        headers: { ...this.headers(), ...(init?.headers ?? {}) },
      });
      const body = (await res.json().catch(() => ({}))) as ApiResult<T>;
      if (!res.ok || !body.ok) {
        return { ok: false, error: body.error ?? `HTTP ${res.status}`, code: body.code };
      }
      return body;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "network error" };
    }
  }

  get<T>(path: string) {
    return this.request<T>(path);
  }
  post<T>(path: string, body: unknown) {
    return this.request<T>(path, { method: "POST", body: JSON.stringify(body) });
  }
  patch<T>(path: string, body: unknown) {
    return this.request<T>(path, { method: "PATCH", body: JSON.stringify(body) });
  }
  delete<T>(path: string) {
    return this.request<T>(path, { method: "DELETE" });
  }
}

interface Session {
  adminKey: string;
  client: ApiClient;
  logout: () => void;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [adminKey, setAdminKey] = useState<string | null>(null);
  const [client, setClient] = useState<ApiClient | null>(null);

  useEffect(() => {
    const stored = localStorage.getItem(KEY_STORAGE);
    if (stored) setAdminKey(stored);
  }, []);

  useEffect(() => {
    if (adminKey) setClient(new ApiClient(adminKey));
    else setClient(null);
  }, [adminKey]);

  const login = useCallback((key: string) => {
    localStorage.setItem(KEY_STORAGE, key);
    setAdminKey(key);
  }, []);

  const logout = useCallback(() => {
    localStorage.removeItem(KEY_STORAGE);
    setAdminKey(null);
  }, []);

  if (!adminKey || !client) {
    return <LoginScreen onLogin={login} />;
  }

  return (
    <SessionContext.Provider value={{ adminKey, client, logout }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): Session {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession must be used inside SessionProvider");
  return ctx;
}

function LoginScreen({ onLogin }: { onLogin: (key: string) => void }) {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const probe = new ApiClient(key);
    const res = await probe.get<{ authenticated: boolean }>("/login");
    if (res.ok) onLogin(key);
    else setError(res.error ?? "Invalid key");
    setBusy(false);
  }

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-xl border border-zinc-800 bg-zinc-900/80 p-6 shadow-lg"
      >
        <h1 className="mb-1 text-xl font-semibold tracking-tight">FTD Control Plane</h1>
        <p className="mb-4 text-sm text-zinc-400">Enter your admin key to sign in.</p>
        <input
          type="password"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="FTD admin key"
          className="mb-3 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-zinc-500"
          autoFocus
        />
        {error && <p className="mb-3 text-sm text-red-400">{error}</p>}
        <button
          type="submit"
          disabled={busy || key.length === 0}
          className="w-full rounded-md bg-zinc-100 px-3 py-2 text-sm font-medium text-zinc-900 hover:bg-white disabled:opacity-50"
        >
          {busy ? "Checking…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}
