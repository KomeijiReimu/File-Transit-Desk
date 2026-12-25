// Apply the user's theme before first paint, including on the CSP-protected desk.
(() => {
  let mode
  try { mode = localStorage.getItem('ftd-theme') } catch {}
  const dark = mode === 'dark' || (mode !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
})()
