import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/desktop.css";
import "./styles/v13.css";
import "./styles/a1.css";
import "./styles/phase3.css";
import "./styles/phase4.css";
import "./styles/settings-v2.css";
import "./styles/image-viewer.css";
import "./styles/long-note.css";
import "./styles/private-vault.css";
import "./styles/notes-fusion.css";
import "./styles/mobile-shell.css";

const container = document.getElementById("root");
if (!container) {
  throw new Error("缺少 #root 容器");
}

ReactDOM.createRoot(container).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
