import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/manrope";
import { App } from "./App";
import { loadPanelWindow } from "./panelWindow";
import "./styles.css";

void loadPanelWindow()
  .catch((error: unknown) => console.warn("Could not identify the browser window.", error))
  .then(() => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>
    );
  });
