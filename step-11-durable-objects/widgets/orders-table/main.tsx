import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { OrdersTable } from "./OrdersTable";
import "../shared/base.css";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
