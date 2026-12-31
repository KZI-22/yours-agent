import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

const stored = localStorage.getItem("yours-theme");
const initial =
  stored === "dark" || stored === "light"
    ? stored
    : window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
document.documentElement.dataset.theme = initial;

createRoot(document.getElementById("root")!).render(<App />);
