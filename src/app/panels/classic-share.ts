// Share: copies a link that opens the full app on the scene as it is now. The scenario travels in
// the link's fragment (embed/embed-link.ts), so nothing is uploaded.
import { errorText, element } from "../dom.ts";
import { encodeInlineScenario, isLocalAddress, shareUrl } from "../embed/embed-link.ts";

export interface ShareSource {
  /** The scenario as a file, with the current view saved in it. */
  scenarioText(): string;
  /** Study parameters the reader set, which a file does not keep. */
  parameters(): Readonly<Record<string, unknown>>;
  report(message: string): void;
}

/** Chat apps and mail cut longer links; browsers open up to about two million characters. */
const LONG_LINK = 8_000, MOST_LINK = 2_000_000;

/** Copies text that is still being made: the browser must see the request within the click itself. */
async function copyText(text: Promise<string>): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof ClipboardItem === "function") {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then(value => new Blob([value], { type: "text/plain" })) })]);
      return true;
    }
  } catch { /* try the older ways */ }
  const value = await text;
  try { await navigator.clipboard.writeText(value); return true; } catch { /* not allowed, or not a secure page */ }
  const box = Object.assign(document.createElement("textarea"), { value });
  document.body.append(box);
  box.select();
  try { return document.execCommand("copy"); } catch { return false; } finally { box.remove(); }
}

export async function shareScene(source: ShareSource): Promise<void> {
  const button = element("btn-share");
  try {
    const link = encodeInlineScenario(source.scenarioText()).then(packedScenario => {
      const url = shareUrl({ simulatorUrl: location.href, packedScenario, parameters: source.parameters() });
      if (url.length > MOST_LINK) throw new RangeError("Too big for a link; use File > Save");
      return url;
    });
    // Reported below; the clipboard may give up before it reads the link.
    link.catch(() => {});
    const copied = await copyText(link), url = await link;
    if (!copied) throw new Error("The browser did not allow copying.");
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = "Share"; }, 1500);
    source.report(isLocalAddress(url) ? "Link copied. It only works on this computer."
      : url.length > LONG_LINK ? `Link copied (${Math.ceil(url.length / 1000)} KB). Some apps cut long links; File > Save makes a file to send instead.` : "Link copied");
  } catch (error) { source.report(`Link not copied: ${errorText(error)}`); }
}
