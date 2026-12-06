import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@kban/board-ui/styles.css";
import "./desktop.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
