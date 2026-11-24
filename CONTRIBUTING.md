# Contributing

Node.js 22.19 or newer and pnpm are required.

```bash
pnpm install
pnpm build
pnpm test
```

- Build before testing; some tests start the built CLI.
- Tests run with a temporary home directory and refuse requests to the default
  ports, so they cannot reach a hub you are using. Keep it that way: pass a
  temporary directory, port 0 and no global configuration.
- A change in behaviour needs a test. Data that belongs to the user (config,
  guides, settings of other tools) needs a test that it survives.
- Small pull requests with a clear description are easiest to review.
