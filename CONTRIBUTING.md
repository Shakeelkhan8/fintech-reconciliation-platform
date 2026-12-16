# Contributing

Thanks for taking a look. Bug reports, questions and pull requests are all welcome.

## Before you start

For anything bigger than a small fix, open an issue first and say what you'd like to change. It saves you from building something that doesn't fit, and me from having to say no to finished work.

## Making a change

1. Fork the repo and create a branch from `main`.
2. Set it up as described in [Develop](README.md#develop). You need Node 24 and Docker.
3. Keep the change small and focused. Add or update tests for anything that changes behaviour.
4. Run `npm test` and `npm run test:e2e` before you push. CI runs both on every pull request.
5. Open a pull request that explains what changed and why.

A few things this codebase cares about, so reviews go quickly:

- Money paths must be safe to run twice. If a job can retry, say what makes the retry harmless.
- Ledger history is never updated or deleted. Corrections are new entries.
- Every query is scoped to a tenant.
- When the matcher isn't sure, it sends the line to a person. Please don't make it guess.

## Licensing of contributions

By opening a pull request, you confirm that you wrote the code (or have the right to submit it), and you agree that it is licensed under this project's [license](LICENSE.md). You also allow the maintainer to offer it under other terms, including commercial ones, alongside that license.

## Security issues

Please don't open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
