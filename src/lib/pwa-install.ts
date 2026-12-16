"use client";

type InstallChoice = { outcome: "accepted" | "dismissed" };

export type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<InstallChoice>;
};

let deferredPrompt: InstallPromptEvent | null = null;

export function captureInstallPrompt(event: Event) {
  event.preventDefault();
  deferredPrompt = event as InstallPromptEvent;
  window.dispatchEvent(new Event("batmail:install-available"));
}

export function hasInstallPrompt() {
  return deferredPrompt !== null;
}

/** Running as the installed app (Home Screen, Dock, Start menu), not a tab. */
export function isInstalledApp() {
  if (typeof window === "undefined") return false;
  const modes = ["standalone", "window-controls-overlay", "minimal-ui", "fullscreen"];
  return (
    modes.some((mode) => window.matchMedia(`(display-mode: ${mode})`).matches) ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export async function promptInstall() {
  const prompt = deferredPrompt;
  if (!prompt) return "unavailable" as const;
  await prompt.prompt();
  const choice = await prompt.userChoice;
  if (choice.outcome === "accepted") deferredPrompt = null;
  return choice.outcome;
}
