/**
 * Whether this browser can share another tab's or the computer's sound. Phones and tablets can't: most have no
 * getDisplayMedia at all, and those that do (some Android browsers) only share the screen, never other apps' audio.
 * So it's desktop only: no phone or tablet (by the browser's own hint, its user agent, or an iPad posing as a Mac).
 */
export function canShareAudio(): boolean {
  if (!navigator.mediaDevices?.getDisplayMedia) return false;
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  if (nav.userAgentData?.mobile) return false;
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|Opera Mini|IEMobile/i.test(navigator.userAgent)) return false;
  if (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) return false; // iPadOS
  return true;
}

/** How to start a song here: "Share audio or open a file" on a computer, "Open a song file" on a phone. */
export const startHint = () => (canShareAudio() ? 'share audio or open a file' : 'open a song file');
