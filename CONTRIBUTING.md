# Contributing

Thanks for looking at reslim. Keep changes small and include a test.

## Running the checks

You need Node 22.22, 24.13, 25.3 or newer.

```sh
node tests/node.js                  # unit tests: no install, no network, no Docker
node tests/node.js --filter tar     # only tests whose name contains "tar"
node tools/check-types.mjs          # JSDoc typedefs in engine/types.js against the keys the engine writes (drift check)
node tools/corpus.mjs               # 115 real images: needs Docker and the network, slow
```

On NixOS, prefix the commands with `nix-shell -p nodejs_22 --run`, for example:

```sh
nix-shell -p nodejs_22 --run "node tests/node.js"
```

Run the corpus only when a change affects the analysis or the rewrites. It
builds real images, so it takes a long time.

## Dependencies

reslim has no runtime or dev dependencies, and a change that adds one will not
be merged. See the rule in [SECURITY.md](SECURITY.md#what-the-tool-does-about-it)
under "Supply chain".

## Pull requests

- Keep a pull request to one change, with a test that fails without it.
- Add a line under the topmost version heading in [CHANGELOG.md](CHANGELOG.md).
- Make sure the tests and the typedef drift check (`tools/check-types.mjs`) pass.

## Security issues

Do not open a public issue for a vulnerability. Report it through GitHub's
private reporting, as described in [SECURITY.md](SECURITY.md).

## Distribution

reslim is distributed as the GitHub Action and the container image
(`ghcr.io/adonisysh/reslim`, from the first release). It is not published on
npm: `package.json` is `"private": true` and stays so.
