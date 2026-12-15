# Security Policy

Security fixes target the current release line.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Use GitHub's private
vulnerability reporting for `plurnk/plurnk-web`:

1. open the repository's **Security** tab (`https://github.com/plurnk/plurnk-web/security/advisories/new`);
2. choose **Report a vulnerability**;
3. include affected versions, impact, reproduction, and any suggested fix.

If private reporting is unavailable, contact the repository owner privately
through their GitHub profile and request a secure reporting channel. Do not
send credentials, OAuth tokens, private model transcripts, or an unsanitized
Plurnk database.

A vulnerability in the daemon or its extensions and modules belongs to
[`plurnk/plurnk-service`](https://github.com/plurnk/plurnk-service/security/policy),
which takes reports the same way.

## Scope

Useful reports include XSS or sanitizer bypasses in rendered Markdown/diagrams,
CSP or origin-isolation bypasses, OAuth PKCE token exposure, approval or
proposal bypasses in the browser client, and vulnerable release artifacts.

The web client relays operator decisions to a daemon that executes local tools
by design; see [`ASSURANCE.md`](https://github.com/plurnk/plurnk-service/blob/main/ASSURANCE.md)
for the trust boundaries and shared-responsibility model.
