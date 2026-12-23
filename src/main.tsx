import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";
import { applyReducedMotion } from "@/lib/reducedMotion";

applyReducedMotion();

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

createRoot(document.getElementById("root")!).render(<App />);
