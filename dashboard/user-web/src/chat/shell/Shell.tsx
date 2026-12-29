import { Silk } from "@/components/Silk";
import { hold } from "@/lib/gl/motion";
import { part } from "@/lib/part";
import { useRoom } from "@/lib/room";
import { Suspense, useEffect } from "react";
import { listenForSearch } from "../search/shortcut";
import { isReadOnly } from "../state/address";
import { connect } from "../state/connection";
import { usePlace } from "../state/place";
import { usePreference } from "../state/preferences";
import { isWorking, useSession } from "../state/session";
import { ui, useUi } from "../state/ui";
import { WorkingRail } from "../tasks/WorkingRail";
import { Welcome } from "../welcome/Welcome";
import { Menu } from "./Menu";
import { Notices } from "./Notices";
import { Pages } from "./Page";
import { Rail } from "./Rail";
import { Talk } from "./Talk";
import { TopBar } from "./TopBar";

const { Part: Search, fetch: fetchSearch } = part(() => import("../search/Search"));

/**
 * The menu, and beside it the conversation or whatever page stands in front of
 * it, with what is being worked on in its margin. Until the server has answered, its
 * frame stands there, so the site opens as itself.
 */
export function Shell() {
  const home = usePlace((s) => s.page === "home");
  const { menu, search, tour } = useUi((s) => s);
  const readOnly = usePlace((s) => isReadOnly(s.page));
  const rail = usePreference("rail");
  const working = useSession(isWorking);
  // The first visit opens on the cloth alone, with a greeting on it.
  const greeting = useSession((s) => !s.welcomed) && !tour;
  const ready = useSession((s) => s.phase === "ready");
  useEffect(() => (ready ? connect() : undefined), [ready]);
  useEffect(listenForSearch, []);
  useEffect(() => {
    if (ready) void fetchSearch().catch(() => {});
  }, [ready]);
  // On a phone the menu and the search take the whole screen, and every frame there is.
  const covered = !useRoom() && (menu || search);
  useEffect(() => hold(covered), [covered]);

  return (
    <>
      {/* It moves on the home page and while he works. Beside words being read it rests. */}
      <Silk moving={working || home} />
      <div
        className="shell"
        data-rail={rail ? "open" : "closed"}
        data-greeting={greeting || undefined}
        data-under={covered || undefined}
        inert={greeting}
      >
        <aside className="shell-rail" inert={!rail}>
          <div className="glass-panel">
            <Rail />
          </div>
        </aside>
        <main data-read-only={readOnly || undefined}>
          <TopBar />
          <div className="relative min-h-0 flex-1">
            {ready ? (
              <>
                <Talk ready={!greeting} />
                <Pages />
                <WorkingRail />
                <Notices />
              </>
            ) : null}
          </div>
        </main>
      </div>
      <Menu open={menu} />
      <Suspense fallback={null}>{search ? <Search /> : null}</Suspense>
      <Welcome />
    </>
  );
}
