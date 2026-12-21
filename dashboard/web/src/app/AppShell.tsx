import { Sidebar } from "@/components/layout/Sidebar";
import { TopBar } from "@/components/layout/TopBar";
import { Outlet, ScrollRestoration } from "react-router-dom";

export function AppShell() {
  return (
    <div className="flex min-h-dvh">
      <a
        href="#content"
        className="sr-only focus:not-sr-only focus:fixed focus:z-50 focus:bg-card focus:p-3"
      >
        Skip to content
      </a>
      <aside className="hidden lg:block sticky top-0 h-dvh w-60 shrink-0 border-r border-border">
        <Sidebar />
      </aside>
      <div className="flex-1 min-w-0">
        <TopBar />
        <main
          id="content"
          className="dashboard-main mx-auto max-w-[1480px] p-4 pb-12 sm:p-6 lg:p-8"
        >
          <Outlet />
        </main>
      </div>
      <ScrollRestoration />
    </div>
  );
}
