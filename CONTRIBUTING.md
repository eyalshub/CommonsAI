# Contributing

Thanks for looking. Commons is a small codebase with strict habits; this page is the short version.

## Set up

```bash
git clone https://github.com/eyalshub/CommonsAI.git commons && cd commons
npm install
npm test            # fixtures replayed through the real server against a mock provider
npm run typecheck
npm run check       # fails if any file mentions private material
```

Node ≥ 22.18 runs the TypeScript directly: there is no build step. All three commands pass in CI on Linux and Windows.

## Rules for a change

- **No network, no paid calls in tests.** Every fixture is invented; use the mock provider.
- **Runtime dependencies are `zod` and `yaml`.** Adding one needs a discussion first.
- **Never commit `.env` or `commons.yaml`.** Keys are referenced as `$NAME`.
- **One change per pull request**, with its tests.
- **Say what a request does when it fails.** The engine fails open and bounded: a new step on the request path needs a time budget.

## Reporting

- A bug or an idea: [open an issue](https://github.com/eyalshub/CommonsAI/issues/new/choose). The most useful thing you can add is what you were trying to build.
- A vulnerability: not an issue; see [SECURITY.md](SECURITY.md).
