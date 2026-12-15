/** Hand the player a file to save, as a browser download. False where there is no page. */
export function downloadText(name: string, text: string, type = 'application/json'): boolean {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return true;
}
