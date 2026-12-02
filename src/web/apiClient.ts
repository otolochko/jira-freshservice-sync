/** The dashboard's view of the server. */
export interface ApiClient {
  request(url: string, options?: RequestInit): Promise<Response>;
  redirectToLogin(expired: boolean): void;
  /** True once the client has sent the browser to the login page. */
  readonly redirecting: boolean;
}

// One API client per dashboard: same-origin /api/ requests with the session cookie, and one redirect to the
// login page after the first 401. Browser globals are read when a request is made, never when it is created.
export function createApiClient(): ApiClient {
  let redirecting = false;
  function redirectToLogin(expired: boolean) {
    if (redirecting) return;
    redirecting = true;
    const target = expired ? '/login?expired=1' : '/login';
    if (typeof window !== 'undefined' && window.location) {
      if (typeof window.location.assign === 'function' && expired) {
        window.location.assign(target);
      } else if (typeof window.location.replace === 'function') {
        window.location.replace(target);
      } else if (typeof window.location.assign === 'function') {
        window.location.assign(target);
      }
    }
  }
  async function request(url: string, options: RequestInit = {}) {
    const target = new URL(url, window.location.origin);
    if (target.origin !== window.location.origin || !target.pathname.startsWith('/api/')) throw new Error('Invalid API destination');
    const headers = new Headers(options.headers || {});
    const response = await fetch(target.href, { ...options, headers, credentials: 'same-origin', redirect: 'error' });
    if (response.status === 401) {
      redirectToLogin(true);
    }
    return response;
  }
  return { request, redirectToLogin, get redirecting() { return redirecting; } };
}
