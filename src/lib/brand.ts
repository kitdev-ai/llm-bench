/**
 * Branding for the reports (issue #6): the footer line and the kitdev logo
 * mark. The logo lives in assets/logo-mark.svg; LOGO_SVG carries the same
 * bytes so the packaged CLI can inline it without reading files at runtime.
 * tests/brand.test.ts fails if the two ever drift apart.
 */

/** The one external link a report may carry (PRD S4.4): the branded footer. */
export const FOOTER_LINK_URL = "https://kitdev.ai/?utm_source=llm-bench&utm_medium=report";

/** The tool page shown next to the footer link. */
export const FOOTER_TOOLS_URL = "https://kitdev.ai/tools/llm-bench/";

/** The footer line in Markdown: kitdev.ai links to the utm URL. */
export function footerMarkdown(): string {
  return `Made by [kitdev.ai](${FOOTER_LINK_URL}) · ${FOOTER_TOOLS_URL}`;
}

/** The kitdev logo mark, inlined into the HTML footer (inline SVG, not a URL). */
export const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" role="img" aria-label="Kitdev">
  <title>Kitdev</title>
  <!-- Mark only: the "K" on a transparent background, for use on any surface.
       Favicon-exact geometry (32-box scaled x16); brand gradient stroke so it
       stays recognisable off the tile. -->
  <defs>
    <linearGradient id="kdMark" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#7C3AED"/>
      <stop offset="100%" stop-color="#4F46E5"/>
    </linearGradient>
  </defs>
  <g stroke="url(#kdMark)" stroke-width="41.6" stroke-linecap="round" stroke-linejoin="round" fill="none">
    <path d="M176 136 V376"/>
    <path d="M344 136 L201.6 256 L344 376"/>
  </g>
</svg>`;
