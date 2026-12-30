import { holdPageSize } from "@/lib/page-size";
import { createRoot } from "react-dom/client";
import "../index.css";
import { startPreferences } from "../chat/state/preferences";
import { App } from "./App";
import { watchGroup } from "./watch";

holdPageSize();
startPreferences();
watchGroup();

createRoot(document.getElementById("root") as HTMLElement).render(<App />);
