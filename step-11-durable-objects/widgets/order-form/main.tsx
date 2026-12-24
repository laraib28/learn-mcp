import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { OrderForm } from "./OrderForm";
import "../shared/base.css";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
