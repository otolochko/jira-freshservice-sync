# Security Policy

## Supported versions

Security fixes go into the latest release (currently 2.x) and `main`. Older releases are not patched; upgrade instead.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**
(private vulnerability reporting). Include:

- what is affected (route, module or setting) and the version or commit;
- steps to reproduce, or a proof of concept;
- the impact you expect (for example credential exposure, authentication bypass, SSRF, data written to Jira or Freshworks).

Do not include real Jira or Freshworks credentials, tokens or customer data in a report.

You can expect an acknowledgement within 7 days. Fixes are prepared privately, released, and then disclosed in
[CHANGELOG.md](CHANGELOG.md), crediting the reporter unless they ask otherwise.

## Scope

In scope: the Sync Hub server, its management API and dashboard, the queue and sync engine, credential and settings
encryption, and the Docker image.

Out of scope: vulnerabilities in Jira, Freshservice or Freshdesk themselves, and findings that need
`ALLOW_INSECURE_LOCAL=true` on a non-loopback host or an already compromised `MANAGEMENT_API_TOKEN`.

## Operating it safely

See [`docs/deployment.md`](docs/deployment.md): set an independent random `MANAGEMENT_API_TOKEN`, set
`SETTINGS_ENCRYPTION_KEY` so stored credentials are encrypted, keep one server process per database, and put the
dashboard behind HTTPS.
