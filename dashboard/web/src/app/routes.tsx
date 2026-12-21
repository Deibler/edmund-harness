import { AgentsPage } from "@/pages/AgentsPage";
import { AlertsPage } from "@/pages/AlertsPage";
import { BgJobsPage } from "@/pages/BgJobsPage";
import { BrownNoseDetailPage } from "@/pages/BrownNoseDetailPage";
import { BrownNosePage } from "@/pages/BrownNosePage";
import { ContactsPage } from "@/pages/ContactsPage";
import { CreditsPage } from "@/pages/CreditsPage";
import { CronPage } from "@/pages/CronPage";
import { DaemonPage } from "@/pages/DaemonPage";
import { LoginPage } from "@/pages/LoginPage";
import { LogsPage } from "@/pages/LogsPage";
import { MediaPage } from "@/pages/MediaPage";
import { OverviewPage } from "@/pages/OverviewPage";
import { PeoplePage } from "@/pages/PeoplePage";
import { RecallPage } from "@/pages/RecallPage";
import { RecoveryPage } from "@/pages/RecoveryPage";
import { SessionDetailPage } from "@/pages/SessionDetailPage";
import { SessionsPage } from "@/pages/SessionsPage";
import { SkillsPage } from "@/pages/SkillsPage";
import { TextsPage } from "@/pages/TextsPage";
import { Navigate, createBrowserRouter } from "react-router-dom";
import { AppShell } from "./AppShell";
import { RequireAuth } from "./RequireAuth";

export const router = createBrowserRouter([
  { path: "/login", element: <LoginPage /> },
  // The SMS line as a messaging app. Outside the shell: it takes the whole
  // window, so it can be opened as an app of its own.
  {
    path: "/texts",
    element: (
      <RequireAuth>
        <TextsPage />
      </RequireAuth>
    ),
  },
  {
    path: "/",
    element: (
      <RequireAuth>
        <AppShell />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <OverviewPage /> },
      { path: "sessions", element: <SessionsPage /> },
      { path: "sessions/:key", element: <SessionDetailPage /> },
      { path: "cron", element: <CronPage /> },
      {
        path: "wrapped",
        lazy: async () => ({ Component: (await import("@/pages/WrappedPage")).WrappedPage }),
      },
      { path: "brownnose", element: <BrownNosePage /> },
      { path: "brownnose/:key", element: <BrownNoseDetailPage /> },
      { path: "agents", element: <AgentsPage /> },
      { path: "bgjobs", element: <BgJobsPage /> },
      { path: "skills", element: <SkillsPage /> },
      { path: "recall", element: <RecallPage /> },
      { path: "alerts", element: <AlertsPage /> },
      { path: "credits", element: <CreditsPage /> },
      { path: "recovery", element: <RecoveryPage /> },
      { path: "people", element: <PeoplePage /> },
      { path: "contacts", element: <ContactsPage /> },
      { path: "logs", element: <LogsPage /> },
      { path: "media", element: <MediaPage /> },
      {
        path: "models",
        lazy: async () => ({ Component: (await import("@/pages/ModelsPage")).ModelsPage }),
      },
      {
        path: "orchestrator",
        lazy: async () => ({
          Component: (await import("@/pages/OrchestratorPage")).OrchestratorPage,
        }),
      },
      {
        path: "orchestrator/:key",
        lazy: async () => ({
          Component: (await import("@/pages/OrchestratorEditorPage")).OrchestratorEditorPage,
        }),
      },
      {
        path: "settings",
        lazy: async () => ({ Component: (await import("@/pages/SettingsPage")).SettingsPage }),
      },
      {
        path: "settings/:section",
        lazy: async () => ({ Component: (await import("@/pages/SettingsPage")).SettingsPage }),
      },
      { path: "daemon", element: <DaemonPage /> },
      { path: "*", element: <Navigate to="/" replace /> },
    ],
  },
]);
