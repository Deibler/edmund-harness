import { useAuth } from "@/features/auth/AuthContext";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowUpRight, ChevronRight, LogOut, Menu, Search, Settings2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Sidebar } from "./Sidebar";
import { pages } from "./navigation";

export function TopBar() {
  const { pathname } = useLocation();
  const { logout } = useAuth();
  const [mobile, setMobile] = useState(false);
  const [search, setSearch] = useState(false);
  const page = pages.find(
    (p) => p.to === pathname || (p.to !== "/" && pathname.startsWith(`${p.to}/`)),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing nested routes also closes the menu.
  useEffect(() => {
    document.title = `${page?.label ?? "Dashboard"} · Edmund Harness`;
    setMobile(false);
    setSearch(false);
  }, [pathname, page?.label]);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (
        e.key.toLowerCase() === "k" &&
        (e.metaKey || e.ctrlKey) &&
        !document.querySelector('[role="dialog"]')
      ) {
        e.preventDefault();
        setSearch(true);
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  return (
    <header className="sticky top-0 z-20 flex items-center justify-between h-16 gap-2 border-b border-border bg-bg/95 backdrop-blur-md px-3 sm:px-6 lg:px-8">
      <div className="flex items-center gap-2 text-sm min-w-0">
        <Dialog.Root open={mobile} onOpenChange={setMobile}>
          <Dialog.Trigger
            className="p-2 rounded-lg hover:bg-card lg:hidden"
            aria-label="Open navigation"
          >
            <Menu size={20} />
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-fg/30 reveal" />
            <Dialog.Content
              aria-describedby={undefined}
              className="fixed inset-y-0 left-0 w-[min(88vw,19rem)] z-50 shadow-xl reveal"
            >
              <Dialog.Title className="sr-only">Dashboard navigation</Dialog.Title>
              <Sidebar close={() => setMobile(false)} />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
        <span className="hidden sm:inline text-muted">{page?.section ?? "Edmund Harness"}</span>
        <ChevronRight size={14} className="hidden sm:block text-muted/70" />
        {page && page.to !== pathname ? (
          <Link className="font-semibold hover:text-accent truncate" to={page.to}>
            {page.label}
          </Link>
        ) : (
          <span className="font-semibold truncate">{page?.label ?? "Dashboard"}</span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2 sm:gap-4">
        <Dialog.Root open={search} onOpenChange={setSearch}>
          <Dialog.Trigger
            aria-label="Search pages"
            className="flex items-center gap-2 text-sm text-muted rounded-lg hover:text-fg px-2.5 h-10 sm:h-9 sm:w-60 sm:bg-card sm:border border-border"
          >
            <Search size={16} />
            <span className="hidden sm:block">Search pages</span>
            <kbd className="hidden sm:inline ml-auto rounded border border-border bg-bg px-1.5 text-[11px] font-sans">
              {/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"} K
            </kbd>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-fg/30 backdrop-blur-sm reveal" />
            <Dialog.Content
              aria-describedby={undefined}
              className="fixed top-[10dvh] left-1/2 -translate-x-1/2 z-50 w-[92vw] max-w-lg rounded-2xl bg-card shadow-xl overflow-hidden reveal"
            >
              <Dialog.Title className="sr-only">Search dashboard pages</Dialog.Title>
              <PageSearch close={() => setSearch(false)} />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
        <button
          type="button"
          onClick={() => void logout()}
          aria-label="Log out"
          className="flex items-center gap-2 rounded-lg p-2 text-sm text-muted hover:bg-card hover:text-fg"
        >
          <LogOut size={16} />
          <span className="hidden sm:inline">Log out</span>
        </button>
      </div>
    </header>
  );
}

function PageSearch({ close }: { close: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const navigate = useNavigate();
  const selected = useRef<HTMLAnchorElement>(null);
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = pages.filter((p) =>
    terms.every((t) => [p.label, p.to, p.section].join(" ").toLowerCase().includes(t)),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolling follows the highlighted result when filtering or using arrow keys.
  useEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [index, query]);
  return (
    <>
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <Search size={18} className="text-muted" />
        <input
          className="min-w-0 flex-1 bg-transparent py-1 outline-none focus-visible:outline-none"
          aria-label="Find a page or setting"
          placeholder="Find a page or setting"
          value={query}
          role="combobox"
          aria-expanded="true"
          aria-controls="page-options"
          aria-activedescendant={matches[index] ? `page-${index}` : undefined}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (!matches.length) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setIndex(
                (index + matches.length + (e.key === "ArrowDown" ? 1 : -1)) % matches.length,
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              close();
              navigate(matches[index].to);
            }
          }}
        />
        <Dialog.Close aria-label="Close search" className="p-1.5 rounded-lg hover:bg-bg">
          <X size={17} />
        </Dialog.Close>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: custom combobox results contain page icons and route context. */}
      <div
        role="listbox"
        tabIndex={-1}
        id="page-options"
        aria-label="Matching pages"
        className="max-h-[55dvh] p-2 overflow-y-auto"
      >
        {matches.map(({ to, label, section, icon: Icon = Settings2 }, i) => (
          // biome-ignore lint/a11y/useSemanticElements: a navigable result must preserve opening in another tab.
          <Link
            role="option"
            aria-selected={index === i}
            id={`page-${i}`}
            to={to}
            key={to}
            ref={i === index ? selected : null}
            onClick={close}
            tabIndex={-1}
            className="flex items-center gap-3 rounded-lg p-3 text-sm aria-selected:bg-bg hover:bg-fg/5"
          >
            <Icon size={16} />
            <span className="font-medium">{label}</span>
            <span className="ml-auto text-xs text-muted">{section}</span>
            <ArrowUpRight size={14} className="text-muted" />
          </Link>
        ))}
      </div>
      {!matches.length ? (
        <p className="text-sm text-muted px-5 pb-5">No pages match that search.</p>
      ) : null}
    </>
  );
}
