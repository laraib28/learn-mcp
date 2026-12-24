import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SalesChart } from "./SalesChart";
import "../shared/base.css";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
