const globeIcon = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="29" fill="#008080" stroke="#000080" stroke-width="2"/><ellipse cx="32" cy="32" rx="14" ry="29" fill="none" stroke="#fff"/><path d="M3 32h58M8 17h48M8 47h48" fill="none" stroke="#fff"/></svg>')}`;

export function classicTemplate(original: string, options: { readonly hasTutorialIcon?: boolean } = {}): string {
  return (options.hasTutorialIcon ? original : original.replaceAll('src="textures/earthy-256.webp"', `src="${globeIcon}"`))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, "")
    .replace("</body>", '  <script type="module" src="/src/app/classic-main.ts"></script>\n  </body>');
}
