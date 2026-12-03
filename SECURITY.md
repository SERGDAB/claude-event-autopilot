# Security

Autopilot is early software: it has had **no outside security review yet**. Use test cards only, and a PIN of 8 or
more characters with letters.

## Reporting a vulnerability

Please report security problems privately, not in a public issue: on GitHub, open the repository's **Security** tab
and choose **Report a vulnerability**. Include what you did, what happened, and the Autopilot version
(`package.json` "version", or the release tag you installed).

We will reply as soon as we can, fix confirmed problems in a new release (release tags are never moved), and credit
you in the release notes if you want.

## What is in scope

- Anything that lets the model (or a web page it visits) read a vault password, a card number or the purchase PIN.
- A purchase or other risky action that goes through without the user's approval.
- The plugin hook or the gate letting the agent's file or shell tools reach Autopilot's secret files.
- The install routes running code that is not the pinned release.

What Autopilot does and does not protect today is written down in the README ("Trust") and in
[docs/INSTALL.md](docs/INSTALL.md#what-is-protected-outside-claude-code).
