import { StrictMode, useMemo } from "react";
import { createRoot } from "react-dom/client";
import "@kban/board-ui/styles.css";
import { parseProjectPath } from "@kban/shared/urls";
import { ProjectPage } from "./components/ProjectPage";
import { Home } from "./components/Home";
import { SiteStats } from "./components/SiteStats";
import { MediaUploadContext, type MediaUploader } from "@kban/board-ui/lib/media";
import { PlatformProvider, type BoardPlatform } from "@kban/board-ui/platform";
import { uploadMedia } from "./lib/files";
import { apiFetch } from "./lib/keys";
import { navigate, usePathname } from "./lib/router";

const platform: BoardPlatform = { navigate, apiFetch };

function App() {
  const path = usePathname();
  // /p/<name>/<uuid>[/docs[/<documentId>]]; the name is cosmetic and ignored.
  const route = parseProjectPath(path);
  const projectId = route?.id;
  const upload = useMemo<MediaUploader | null>(() => (projectId ? (file) => uploadMedia(projectId, file) : null), [projectId]);
  if (route) {
    // Keyed by project only, so switching tabs keeps the live connection.
    return (
      <MediaUploadContext.Provider value={upload}>
        <ProjectPage key={route.id} projectId={route.id} view={route.view} />
      </MediaUploadContext.Provider>
    );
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
