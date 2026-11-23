// Expands "~", "~/x" and "~\x" only; "~foo" is a relative name, not a home.
export function expandTilde(p: string, home: string): string {
  if (p === "~") {
    return home;
  }
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return home + p.slice(1);
  }
  return p;
}

// Inverse of expandTilde for writing config. Skipped on Windows, where
// "~" is only expanded by PowerShell and full paths are what tools accept.
export function shortenHome(p: string, home: string, platform: string = process.platform): string {
  if (platform === "win32" || !home) {
    return p;
  }
  if (p === home) {
    return "~";
  }
  if (p.startsWith(home + "/")) {
    return "~" + p.slice(home.length);
  }
  return p;
}
