/**
 * "Too many failed attempts. You can try again at 16:52 (in 6 minutes)."
 * Formatted in the browser, so the time is the viewer's own, not the server's (UTC).
 */
export function lockoutMessage(error: string, unlockAt?: string, now = Date.now()): string {
  const at = unlockAt ? new Date(unlockAt) : null;
  if (!at || Number.isNaN(at.getTime())) return error;
  const minutes = Math.max(1, Math.ceil((at.getTime() - now) / 60_000));
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `${error} You can try again at ${time} (in ${minutes} minute${minutes === 1 ? "" : "s"}).`;
}
