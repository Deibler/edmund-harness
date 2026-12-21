import { ArrowLeft, ChevronRight, Settings2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import logo from "../../../media/logo.png";
import { sections, settings } from "./navigation";

export function Sidebar({ close }: { close?: () => void }) {
  const { pathname } = useLocation();
  const onSettings = pathname.startsWith("/settings");
  const [config, setConfig] = useState(onSettings);
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    setConfig(onSettings);
  }, [onSettings]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: rerun when the route or visible navigation changes.
  useEffect(() => {
    const current = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (current) current.scrollIntoView({ block: "nearest" });
    else nav.current?.scrollTo(0, 0);
  }, [pathname, config]);
  return (
    <div className="flex flex-col h-full bg-card">
      <div className="flex justify-between items-center px-6 py-5">
        <Link to="/" aria-label="Edmund Harness overview" onClick={close}>
          <img src={logo} alt="Edmund" width={138} height={41} />
        </Link>
        {close ? (
          <button
            type="button"
            className="p-2 rounded-lg hover:bg-bg"
            onClick={close}
            aria-label="Close navigation"
          >
            <X size={20} />
          </button>
        ) : null}
      </div>
      {config ? (
        <button
          type="button"
          className="flex items-center gap-2 text-sm font-medium text-accent px-6 pb-4"
          onClick={() => setConfig(false)}
        >
          <ArrowLeft size={16} /> Main menu
        </button>
      ) : null}
      <nav
        ref={nav}
        aria-label={config ? "Settings" : "Main"}
        key={config ? "settings" : "main"}
        className="nav-list min-h-0 flex-1 overflow-y-auto overscroll-contain space-y-5 px-3 pb-5"
      >
        {(config ? settings : sections).map(({ title, items }) => (
          <section key={title}>
            <h2 className="eyebrow mb-1 px-3 pt-1">{title}</h2>
            {items.map(({ to, label, icon: Icon }) => (
              <NavLink key={to} className="nav-item" to={to} end={to === "/"} onClick={close}>
                {Icon ? <Icon size={17} /> : null}
                {label}
              </NavLink>
            ))}
          </section>
        ))}
      </nav>
      <div className="p-3 border-t border-border">
        <button
          className="nav-item"
          type="button"
          aria-expanded={config}
          onClick={() => setConfig(!config)}
        >
          <Settings2 size={18} /> Settings{" "}
          <ChevronRight size={16} className={config ? "ml-auto rotate-180" : "ml-auto"} />
        </button>
      </div>
    </div>
  );
}
