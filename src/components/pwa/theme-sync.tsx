"use client";

import { useEffect } from "react";

type ThemeMode = "light" | "dark" | "system";

export function applyDocumentTheme(mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  const prefersDark =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const effectiveDark = mode === "dark" || (mode === "system" && prefersDark);
  document.documentElement.setAttribute("data-theme", effectiveDark ? "dark" : "light");

  const themeColor = effectiveDark ? "#0d1316" : "#d8e1e5";
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  metas.forEach((meta) => {
    meta.setAttribute("content", themeColor);
  });
}

export function ThemeSync() {
  useEffect(() => {
    let mode: ThemeMode = "system";
    try {
      const stored = globalThis.localStorage?.getItem("tether-theme");
      if (stored === "light" || stored === "dark" || stored === "system") {
        mode = stored;
      }
    } catch {
      // ignore storage errors
    }

    applyDocumentTheme(mode);

    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      let current: ThemeMode = "system";
      try {
        const stored = globalThis.localStorage?.getItem("tether-theme");
        if (stored === "light" || stored === "dark" || stored === "system") {
          current = stored;
        }
      } catch {
        // ignore storage errors
      }
      if (current === "system") {
        applyDocumentTheme("system");
      }
    };
    media.addEventListener("change", onChange);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== "tether-theme") return;
      let nextMode: ThemeMode = "system";
      try {
        const stored = globalThis.localStorage?.getItem("tether-theme");
        if (stored === "light" || stored === "dark" || stored === "system") {
          nextMode = stored;
        }
      } catch {
        // ignore storage errors
      }
      applyDocumentTheme(nextMode);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      media.removeEventListener("change", onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return null;
}
