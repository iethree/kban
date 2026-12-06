import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@kban/board-ui/styles.css";
import "./desktop.css";
import { App } from "./App";
import { SettingsApp } from "./Settings";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {location.pathname === "/settings" ? <SettingsApp /> : <App />}
  </StrictMode>,
);
