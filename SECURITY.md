# Security

The factory runs an agent on text that other people write, so its container is a security boundary.
Report a problem with it in private: **Security** > **Advisories** > **Report a vulnerability**. Do not put the
details in a public issue. If that button is missing, open an issue that only asks for a private contact.

In scope:

- a way for a run to reach this computer, another run, or a network host that is not allowed
- the Azure DevOps or GitHub token inside a container, or any secret in a log, a run folder or the site
- code from the repository or the agent that runs on the computer itself
- opening or changing anything on the site without the access key
- a push that changes a branch the factory did not make, or that drops commits from one

What a run can reach on purpose is in `README.md`, *What a run can reach*. Fixes go to `main`; older versions get none.
