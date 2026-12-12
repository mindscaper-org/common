# Mindscaper shared code

This repository owns the shared Mindscaper libraries and tools, and runs cross-product integration.

## Build from source

Use the Node.js version in the assembled workspace’s `.nvmrc`.

```sh
node .github/actions/assemble-workspace/main.mjs
cd .scape/workspace
npm ci
npm run build
```

See the [repository ownership guide](https://github.com/mindscaper-org/common/blob/main/docs/architecture/repository-ownership.md) for cross-repository development and verification.

Source is licensed under [AGPL-3.0-only](LICENSE).
