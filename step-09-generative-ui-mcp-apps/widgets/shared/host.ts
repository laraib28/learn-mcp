import type { App } from "@modelcontextprotocol/ext-apps";
import { useEffect } from "react";

// The first text block of a tool result: the server's own explanation when a call failed.
export function textOf(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const first = content.find((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string");
  return first ? first.text : null;
}

type Insets = { top: number; right: number; bottom: number; left: number };

// Safe-area insets are pixels the host wants left free (a notch, the chat composer). They become
// the --safe-* variables that base.css adds to the page padding.
function applySafeArea(insets: Insets | undefined) {
  const style = document.documentElement.style;
  for (const side of ["top", "right", "bottom", "left"] as const) style.setProperty(`--safe-${side}`, `${insets?.[side] ?? 0}px`);
}

export function useSafeArea(app: App | null): void {
  useEffect(() => {
    if (!app) return;
    applySafeArea(app.getHostContext()?.safeAreaInsets);
    const onChange = (context: { safeAreaInsets?: Insets }) => {
      if (context.safeAreaInsets) applySafeArea(context.safeAreaInsets);
    };
    // addEventListener, not the onhostcontextchanged setter, so useHostStyles' own listener stays.
    app.addEventListener("hostcontextchanged", onChange);
    return () => app.removeEventListener("hostcontextchanged", onChange);
  }, [app]);
}

// A number in the host's language, always with two decimals, as money is shown.
export function moneyFormat(locale: string | undefined): Intl.NumberFormat {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
