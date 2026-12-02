// Login page behaviour (public/login.html): theme toggle, show/hide token, the expired-session banner, and the
// sign-in request with its error messages and the HTTP 429 lockout countdown.
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = byId<HTMLFormElement>('login-form');
const tokenInput = byId<HTMLInputElement>('token');
const toggleBtn = byId<HTMLButtonElement>('toggle-token');
const toggleIcon = byId<HTMLElement>('toggle-token-icon');
const submitBtn = byId<HTMLButtonElement>('submit-btn');
const submitLabel = byId<HTMLElement>('submit-label');
const errorBox = byId<HTMLElement>('login-error');
const expiredBanner = byId<HTMLElement>('expired-banner');
const themeToggle = byId<HTMLButtonElement>('theme-toggle');
const themeIcon = byId<HTMLElement>('theme-icon');

function syncThemeIcon() {
  const isDark = document.documentElement.classList.contains('dark');
  themeIcon.className = isDark ? 'icon-sun' : 'icon-moon';
  const label = isDark ? 'Switch to light theme' : 'Switch to dark theme';
  themeToggle.setAttribute('aria-label', label);
  themeToggle.setAttribute('title', label);
}
syncThemeIcon();

themeToggle.addEventListener('click', function () {
  const isDark = document.documentElement.classList.contains('dark');
  const next = isDark ? 'light' : 'dark';
  document.documentElement.classList.remove('dark', 'light');
  document.documentElement.classList.add(next);
  try { localStorage.setItem('theme', next); } catch (_e) { /* storage unavailable */ }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) meta.content = next;
  syncThemeIcon();
});

const params = new URLSearchParams(window.location.search);
if (params.get('expired') === '1') {
  expiredBanner.hidden = false;
}

let lockoutTimer: number | null = null;
let submitting = false;

function setError(message: string) {
  if (!message) {
    errorBox.hidden = true;
    errorBox.textContent = '';
    tokenInput.setAttribute('aria-invalid', 'false');
    tokenInput.removeAttribute('aria-describedby');
    return;
  }
  errorBox.textContent = '';
  const icon = document.createElement('i');
  icon.className = 'icon-triangle-alert mt-0.5 shrink-0';
  icon.setAttribute('aria-hidden', 'true');
  const span = document.createElement('span');
  span.textContent = message;
  errorBox.appendChild(icon);
  errorBox.appendChild(span);
  errorBox.hidden = false;
  tokenInput.setAttribute('aria-invalid', 'true');
  tokenInput.setAttribute('aria-describedby', 'login-error');
}

function clearLockout() {
  if (lockoutTimer) {
    clearInterval(lockoutTimer);
    lockoutTimer = null;
  }
  submitBtn.disabled = false;
  submitLabel.textContent = 'Sign in';
}

function startLockout(seconds: number) {
  clearLockout();
  let remaining = Math.max(1, Math.ceil(seconds));
  submitBtn.disabled = true;
  const update = function () {
    if (remaining <= 0) {
      clearLockout();
      setError('');
      return;
    }
    setError('Too many failed attempts. Try again in ' + remaining + 's.');
    remaining -= 1;
  };
  update();
  lockoutTimer = setInterval(update, 1000);
}

toggleBtn.addEventListener('click', function () {
  const showing = tokenInput.type === 'text';
  tokenInput.type = showing ? 'password' : 'text';
  toggleBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
  toggleBtn.setAttribute('aria-label', showing ? 'Show token' : 'Hide token');
  toggleBtn.setAttribute('title', showing ? 'Show token' : 'Hide token');
  toggleIcon.className = showing ? 'icon-eye' : 'icon-eye-off';
});

tokenInput.addEventListener('input', function () {
  if (!lockoutTimer && tokenInput.getAttribute('aria-invalid') === 'true') {
    setError('');
  }
});

async function signIn(event: SubmitEvent) {
  event.preventDefault();
  if (submitting || lockoutTimer) return;

  const token = tokenInput.value.trim();
  if (!token) {
    setError('Enter the management API token.');
    tokenInput.focus();
    return;
  }

  setError('');
  expiredBanner.hidden = true;
  submitting = true;
  submitBtn.disabled = true;
  submitLabel.textContent = 'Signing in...';

  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      redirect: 'error',
      body: JSON.stringify({ token: token })
    });

    if (res.ok) {
      window.location.replace('/');
      return;
    }

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after')) || 60;
      startLockout(retryAfter);
      tokenInput.focus();
      return;
    }

    let body: { error?: string } = {};
    try { body = await res.json(); } catch (_e) { /* not JSON */ }
    if (res.status === 401) {
      setError('Invalid management token. Check the value and try again.');
      tokenInput.focus();
      tokenInput.select();
    } else {
      setError(body.error || 'Sign in failed (HTTP ' + res.status + ').');
      tokenInput.focus();
    }
  } catch (_err) {
    setError('Unable to reach the sync server. Try again.');
    tokenInput.focus();
  } finally {
    submitting = false;
    if (!lockoutTimer) {
      submitBtn.disabled = false;
      submitLabel.textContent = 'Sign in';
    }
  }
}

form.addEventListener('submit', (event) => { void signIn(event); });
