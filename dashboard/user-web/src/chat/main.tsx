import { followKeyboard } from "@/lib/keyboard";
import { holdPageSize } from "@/lib/page-size";
import { createRoot } from "react-dom/client";
import "../index.css";
import { App } from "./App";
import { startCover } from "./state/cover";
import { startPreferences } from "./state/preferences";
import { start } from "./state/session";
import { takeTicket } from "./state/ticket";

holdPageSize();
startPreferences();
startCover();
followKeyboard();
// An invitation always asks first: the browser may still be signed in as someone else.
if (!takeTicket()) void start();

createRoot(document.getElementById("root") as HTMLElement).render(<App />);
