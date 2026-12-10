# Security policy

## Reporting a vulnerability

Please report security issues privately, not in a public issue or pull request.

Use GitHub's private vulnerability reporting:
[**Report a vulnerability**](https://github.com/mindify-ai/Astra/security/advisories/new). Include what you found,
the steps to reproduce it, the version or commit, and the impact you think it has.

What to expect:

- We acknowledge a report within 3 business days.
- We send an assessment and a planned fix date within 10 business days.
- We tell you when the fix ships and, if you like, credit you in the advisory.

Please give us a reasonable time to fix an issue before you disclose it, and don't access other people's data,
degrade the hosted service or run automated scans against it while you test.

## Supported versions

Security fixes go to the latest release and to `main`. Older releases don't receive fixes; update to the latest.

## Scope

In scope: this repository's code (the desktop and mobile apps, the web app, `astrad`, the relay `astra-server`,
the Terraform in `infra/`) and the hosted relay and web app at `goastra.cloud.run`.

Out of scope: the agents and model providers Astra connects to (report those to their vendors), denial of service
by volume, and findings that need a compromised device or a malicious workspace owner.

## How Astra is built to stay secure

- API keys and provider tokens stay on runner nodes, in the OS keychain. The relay never stores them and never runs
  agents.
- Remote access between a browser and a computer is end-to-end encrypted; the relay only forwards it.
- Dependencies, leaked credentials and workflows are scanned on every pull request
  (`.github/workflows/security.yml`).

The latest review, its findings and their status are in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).
