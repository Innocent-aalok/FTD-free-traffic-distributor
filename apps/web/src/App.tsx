import { useState } from "react";
import { Activity, CloudUpload, Globe, KeyRound, LayoutDashboard, LogOut, Mail, Radar, ScanSearch, ShieldCheck } from "lucide-react";
import { SessionProvider, useSession } from "./lib/session";
import { AppKeysPanel } from "./components/appkeys";
import { EmailPanel } from "./components/email";
import { AddProviderDialog, ConnectionsTable, OverviewCards } from "./components/dashboard";
import { FailoverPanel } from "./components/failover";
import { ScannerPanel } from "./components/scanner";
import { ShieldPanel } from "./components/shield";
import { StoragePanel } from "./components/storage";
import { WatchdogPanel } from "./components/watchdog";
import { cn } from "./lib/utils";

type Tab = "overview" | "storage" | "email" | "sdk" | "scanner" | "shield" | "failover" | "watchdog";

const TABS: { id: Tab; label: string; icon: typeof Radar }[] = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "storage", label: "Storage Hub", icon: CloudUpload },
  { id: "email", label: "Email Router", icon: Mail },
  { id: "sdk", label: "SDK & Keys", icon: KeyRound },
  { id: "scanner", label: "Site Scanner", icon: ScanSearch },
  { id: "shield", label: "Auto-Shield", icon: ShieldCheck },
  { id: "failover", label: "DNS Failover", icon: Globe },
  { id: "watchdog", label: "Keep-Alive & Watchdog", icon: Activity },
];

function Shell() {
  const { logout } = useSession();
  const [adding, setAdding] = useState(false);
  const [tab, setTab] = useState<Tab>("overview");

  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex size-9 items-center justify-center rounded-lg bg-zinc-100 text-zinc-900">
            <Radar className="size-5" />
          </span>
          <div>
            <h1 className="text-lg font-semibold tracking-tight">FTD Control Plane</h1>
            <p className="text-xs text-zinc-500">
              Free Traffic Distributor — direct routing, zero proxy loop
            </p>
          </div>
        </div>
        <button
          onClick={logout}
          className="inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
        >
          <LogOut className="size-4" />
          Sign out
        </button>
      </header>

      <nav
        aria-label="Dashboard sections"
        className="mb-6 flex gap-1 overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-900/70 p-1"
      >
        {TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            aria-current={tab === id ? "page" : undefined}
            className={cn(
              "flex items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition-colors",
              tab === id ? "bg-zinc-100 text-zinc-900" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100",
            )}
          >
            <Icon className="size-4" />
            {label}
          </button>
        ))}
      </nav>

      <main className="space-y-6">
        {tab === "overview" && (
          <>
            <OverviewCards />
            <ConnectionsTable onAdd={() => setAdding(true)} />
          </>
        )}
        {tab === "storage" && <StoragePanel />}
        {tab === "email" && <EmailPanel />}
        {tab === "sdk" && <AppKeysPanel />}
        {tab === "scanner" && <ScannerPanel />}
        {tab === "shield" && <ShieldPanel />}
        {tab === "failover" && <FailoverPanel />}
        {tab === "watchdog" && <WatchdogPanel />}
      </main>

      {adding && (
        <AddProviderDialog onClose={() => setAdding(false)} onSaved={() => undefined} />
      )}

      <footer className="mt-10 border-t border-zinc-800/60 pt-4 text-xs text-zinc-600">
        FTD never proxies visitor traffic. Failover switches DNS CNAMEs; storage and email go
        straight to providers via presigned URLs and provider APIs.
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <SessionProvider>
      <Shell />
    </SessionProvider>
  );
}
