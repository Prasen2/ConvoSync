import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PopupApp } from "./popup-app";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("ConvoSync popup root was not found.");

createRoot(root).render(
  <StrictMode>
    <PopupApp />
  </StrictMode>
);
