import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@kban/board-ui/styles.css";
import { parseProjectPath } from "@kban/shared/urls";
import { ProjectPage } from "./components/ProjectPage";
import { Home } from "./components/Home";
import { SiteStats } from "./components/SiteStats";
import { PlatformProvider, type BoardPlatform } from "@kban/board-ui/platform";
import { apiFetch } from "./lib/keys";
import { navigate, usePathname } from "./lib/router";

const platform: BoardPlatform = { navigate, apiFetch };

function App() {
  const path = usePathname();
  // /p/<name>/<uuid>[/docs[/<documentId>]]; the name is cosmetic and ignored.
  const route = parseProjectPath(path);
  if (route) {
    // Keyed by project only, so switching tabs keeps the live connection.
    return <ProjectPage key={route.id} projectId={route.id} view={route.view} />;
  }
  // Unlisted: nothing links here.
  if (path === "/stats") return <SiteStats />;
  return <Home />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlatformProvider value={platform}>
      <App />
    </PlatformProvider>
  </StrictMode>,
);
