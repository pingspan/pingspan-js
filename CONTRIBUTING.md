# Contributing

Thanks for helping. PingSpan's packages are built in a private repository and copied here
on each release, so a pull request here is not merged as it is: when we accept one, we
apply the same change in our repository with you as co-author, and close your pull request
with a link to the release that ships it.

1. For anything bigger than a small fix, open an
   [issue](https://github.com/pingspan/pingspan-js/issues) first, so we can agree on the
   change before you write it.
2. Change the package's `src/`, add or update its tests in `test/`, and run
   `pnpm test` and `pnpm typecheck` from the repository root.
3. Don't edit `src/gen/`: it is generated from `openapi/openapi.yaml`.
4. Open the pull request with a title in the
   [Conventional Commits](https://www.conventionalcommits.org) form and the package as its
   scope, such as `fix(sdk): retry a send after a 503`.

By opening a pull request you agree that your change is licensed under the
[MIT License](LICENSE).
