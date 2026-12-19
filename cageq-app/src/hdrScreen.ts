import { useEffect, useState } from "react";

/** Whether the window is on a screen with HDR turned on in Windows, and the browser has what
 *  showing it takes (hdrCanvas.ts). Follows the screen: it's also false for a moment after the app
 *  starts, until the browser has asked it. */
export function useHdrScreen(): boolean {
  const [query] = useState(() => window.matchMedia("(dynamic-range: high)"));
  const [hdr, setHdr] = useState(query.matches);
  useEffect(() => {
    const update = () => setHdr(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [query]);
  return hdr && "gpu" in navigator;
}
