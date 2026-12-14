# Vendored front-end assets

Served locally so the dashboard needs no CDN: the Content Security Policy allows scripts, styles and fonts from `'self'` only.
Alpine.js is the CSP build, which parses the `x-*` expressions itself instead of evaluating them, so the policy needs no `'unsafe-eval'`.
The files are unmodified copies from the npm registry tarballs.

| File | Package | Version | License | sha256 |
|---|---|---|---|---|
| `alpinejs/alpine.min.js` (`dist/cdn.min.js`) | `@alpinejs/csp` | 3.17.6 | [MIT](alpinejs/LICENSE) | `4f1fac7f289fcd8ef4d00f8d0d99a002afe0bcc98c8807bc585b0992bf7fc892` |
| `fontawesome/css/fontawesome.min.css` | `@fortawesome/fontawesome-free` | 6.5.1 | [Icons CC BY 4.0, code MIT](fontawesome/LICENSE.txt) | `8eb5b44ce5971a501e5a17954c464b80aba0c4604675b5603a7f456459af88a1` |
| `fontawesome/css/brands.min.css` | `@fortawesome/fontawesome-free` | 6.5.1 | [Icons CC BY 4.0, code MIT](fontawesome/LICENSE.txt) | `321e5ebea077d3b3be03f5b0218ceab2259cf6e93035aa8644e7970a054fd687` |
| `fontawesome/webfonts/fa-brands-400.woff2` | `@fortawesome/fontawesome-free` | 6.5.1 | [SIL OFL 1.1](fontawesome/LICENSE.txt) | `3a8924cd5203a28628716aedb5cef0943da4c3b44e3ffcee90ab06387b41c490` |
| `geist/Geist-Variable.woff2` (`dist/fonts/geist-sans/`) | `geist` | 1.9.2 | [SIL OFL 1.1](geist/LICENSE.txt) | `3626eba547294501c8a4d662c7d9ea3b49734409a4c5a1ccf12fa86429b1687e` |
| `geist/GeistMono-Variable.woff2` (`dist/fonts/geist-mono/`) | `geist` | 1.9.2 | [SIL OFL 1.1](geist/LICENSE.txt) | `5d93ee62680bbec1abc5405c2658311f9396f6f9a821ef8551ec463887e600d4` |
| `lucide/lucide.css` (`font/`) | `lucide-static` | 1.81.0 | [ISC / MIT](lucide/LICENSE) | `55396e371bc4af1cc1f5a3b216767a2601a2cea4a20ddb10beb77aee0a58d519` |
| `lucide/lucide.woff2` (`font/`) | `lucide-static` | 1.81.0 | [ISC / MIT](lucide/LICENSE) | `9948cf15ef87752138d24945208813a40f0e0d6cee86303e8350cc1310679887` |

Only `woff2` fonts are vendored; the `.eot`/`.woff`/`.ttf`/`.svg` fallbacks named in the CSS are not needed by current browsers. Font Awesome is kept only for brand marks (Jira, Slack, Teams, Discord), which Lucide does not provide; interface icons are Lucide (`icon-*` classes). The Geist `@font-face` rules live in `public/tailwind.input.css`.

Each vendor directory ships the full upstream license text alongside its assets (`alpinejs/LICENSE`, `fontawesome/LICENSE.txt`, `geist/LICENSE.txt`, `lucide/LICENSE`). Because the `@alpinejs/csp` npm tarball omits the repository root `LICENSE.md`, `alpinejs/LICENSE` is taken from the matching `alpinejs/alpine` Git tag together with the MIT notice of the bundled `@vue/reactivity`.

`@alpinejs/csp` is also a devDependency at the same exact version: `src/tests/dashboardCspExpressions.test.ts` checks that `alpinejs/alpine.min.js` is byte for byte its `dist/cdn.min.js` and runs every expression of `public/index.html` through its parser. Update both together.

Refresh: in an empty temp directory run `npm pack <package>@<version>`, extract the tarball, copy the files above and the package's `LICENSE*` file from it (never run package scripts), and update the versions, licenses, and sha256 values here.
