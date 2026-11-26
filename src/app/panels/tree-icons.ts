// 16 x 16 SVG symbols for the Scenario Objects tree, drawn in the Win95 palette so they look
// the same on every platform (emoji glyphs differ by OS and font). `currentColor` picks up the
// constellation's own colour where an icon is tinted.
import type { MoverType } from "../../core/types.ts";

const svg = (body: string): string =>
  `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">${body}</svg>`;

export const TREE_ICONS = {
  earth: svg(`<circle cx="8" cy="8" r="6.5" fill="#1f5fbf" stroke="#000" stroke-width="1"/>
    <path d="M4 4.5c1.5-.6 2.6.2 2.4 1.4-.2 1-1.6.9-1.7 2.1-.1 1 1 1.5.7 2.6-.2.7-.9.9-1.6.6A6 6 0 0 1 4 4.5zM9 2.4c1 .4 1.3 1.3 2.4 1.2.9 0 1.6.7 1.5 1.6-.1 1-1.1 1-1.3 2-.2 1.1.8 1.7.3 2.9-.4.9-1.5.8-1.8 1.8-.2.8-.8 1-1.4.7-.3-1.2.4-2-.2-3-.5-.8-1.6-.6-1.8-1.6-.2-1.1 1.1-1.5 1.1-2.6 0-.9-.6-1.4 1.2-3z" fill="#3fa34d"/>`),
  moon: svg(`<circle cx="8" cy="8" r="6.5" fill="#c8c8c8" stroke="#000" stroke-width="1"/>
    <circle cx="5.5" cy="6" r="1.4" fill="#9a9a9a"/><circle cx="10" cy="10" r="1.8" fill="#9a9a9a"/><circle cx="10.5" cy="5" r=".9" fill="#9a9a9a"/><circle cx="5.5" cy="10.5" r=".8" fill="#9a9a9a"/>`),
  folder: svg(`<path d="M1.5 4.5V13.5H14.5V5.5H7.5L6 3.5H2.5z" fill="#ffe680" stroke="#806600" stroke-width="1" stroke-linejoin="round"/>
    <path d="M1.5 6.5H14.5" stroke="#806600" stroke-width="1"/>`),
  folderOpen: svg(`<path d="M1.5 4.5V13.5H12.5L14.5 7.5H4.5L1.5 13.5" fill="#ffe680" stroke="#806600" stroke-width="1" stroke-linejoin="round"/>
    <path d="M1.5 13.5V3.5H5.5L7 5H12.5V7.5" fill="none" stroke="#806600" stroke-width="1" stroke-linejoin="round"/>`),
  constellation: svg(`<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="2 1.5"/>
    <circle cx="8" cy="2.5" r="1.8" fill="currentColor" stroke="#000" stroke-width=".6"/><circle cx="12.8" cy="10.8" r="1.8" fill="currentColor" stroke="#000" stroke-width=".6"/><circle cx="3.2" cy="10.8" r="1.8" fill="currentColor" stroke="#000" stroke-width=".6"/>`),
  satellite: svg(`<rect x="6" y="6" width="4" height="4" fill="#c0c0c0" stroke="#000" stroke-width="1"/>
    <rect x="0.5" y="6" width="4.5" height="4" fill="#1f3f9f" stroke="#000" stroke-width=".8"/><rect x="11" y="6" width="4.5" height="4" fill="#1f3f9f" stroke="#000" stroke-width=".8"/>
    <path d="M2.75 6v4M13.25 6v4" stroke="#7fa0ff" stroke-width=".7"/><path d="M8 6V3M6.5 2.5h3" stroke="#000" stroke-width="1"/>`),
  sensor: svg(`<path d="M8 3L2.5 13.5H13.5z" fill="#7fd0ff" fill-opacity=".55" stroke="#1f5f9f" stroke-width="1" stroke-linejoin="round"/>
    <rect x="6" y="1" width="4" height="3" fill="#808080" stroke="#000" stroke-width=".8"/>`),
  target: svg(`<path d="M8 15C4.5 10.5 3 8.5 3 6a5 5 0 0 1 10 0c0 2.5-1.5 4.5-5 9z" fill="#d42a2a" stroke="#000" stroke-width="1" stroke-linejoin="round"/>
    <circle cx="8" cy="6" r="1.8" fill="#fff"/>`),
  aircraft: svg(`<path d="M8 1c.8 0 1.1.9 1.1 1.8V6l5.4 3v1.6L9.1 9v3.2l1.6 1.3V15L8 14.2 5.3 15v-1.5l1.6-1.3V9L1.5 10.6V9l5.4-3V2.8C6.9 1.9 7.2 1 8 1z" fill="#c0c0c0" stroke="#000" stroke-width=".8" stroke-linejoin="round"/>`),
  ship: svg(`<path d="M1 9.5H15L12.8 13.5H3.2z" fill="#404040" stroke="#000" stroke-width=".8" stroke-linejoin="round"/>
    <rect x="5" y="6" width="5.5" height="3.5" fill="#e0e0e0" stroke="#000" stroke-width=".8"/><rect x="6.2" y="3" width="2.2" height="3" fill="#d42a2a" stroke="#000" stroke-width=".8"/>
    <path d="M6.3 7.6h.9M8 7.6h.9" stroke="#1f3f9f" stroke-width="1"/><path d="M.5 15c1.2-.8 2.3-.8 3.5 0s2.3.8 3.5 0 2.3-.8 3.5 0 2.3.8 3.5 0" fill="none" stroke="#1f5fbf" stroke-width=".9"/>`),
  vehicle: svg(`<path d="M1.5 11V8l2-3.5h6.5L12 7.5h2.5V11z" fill="#3f7f3f" stroke="#000" stroke-width=".8" stroke-linejoin="round"/>
    <path d="M4.3 5.3h2.5v2.2H3z" fill="#bfe0ff" stroke="#000" stroke-width=".5"/><circle cx="4.5" cy="11.5" r="1.8" fill="#202020"/><circle cx="11.5" cy="11.5" r="1.8" fill="#202020"/>`),
  uav: svg(`<path d="M8 4.5l1 2.5h5.5v1.5L9 9.5l-.3 3 1.8 1v1L8 14l-2.5.5v-1l1.8-1-.3-3L1.5 8.5V7H7z" fill="#909090" stroke="#000" stroke-width=".7" stroke-linejoin="round"/>
    <path d="M8 2v2.5" stroke="#000" stroke-width="1"/>`),
} as const;

export function moverIcon(type: MoverType | undefined): string {
  return type === "ship" ? TREE_ICONS.ship : type === "vehicle" ? TREE_ICONS.vehicle : type === "uav" ? TREE_ICONS.uav : TREE_ICONS.aircraft;
}
