// Applies the saved or system theme before the first paint, so light mode does not flash dark. Loaded as a
// blocking classic <script src="/assets/theme.js"> at the top of <head> on the dashboard and the login page.
let saved: string | null = null;
try { saved = localStorage.getItem('theme'); } catch (_e) { /* storage unavailable */ }
const theme = saved || (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
const root = document.documentElement;
root.classList.remove('dark', 'light');
root.classList.add(theme);
const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
if (meta) meta.content = saved ? theme : 'light dark';
