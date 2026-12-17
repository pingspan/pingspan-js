#!/usr/bin/env bash
# The npm steps of .github/workflows/publish.yml, in two parts so that the job holding the
# OIDC token that can publish runs no install or build code:
#
#   publish-npm.sh pack <paths-json> <out-dir>
#     In a checkout of a release tag, with dependencies installed: for each package folder
#     in <paths-json> (such as ["sdk"]), checks that its tag <folder>-v<version> points at
#     this commit, builds it and packs it into <out-dir>. A version npm already has is
#     skipped.
#   publish-npm.sh publish <dir>
#     Publishes the tarballs in <dir> in dependency order, with provenance, skipping
#     versions npm has. Each release tag publishes in its own run, so before publishing a
#     package it waits, up to DEPS_WAIT_SECONDS, until npm has the @pingspan versions the
#     package depends on: a package released with the SDK never reaches npm before the SDK
#     version it needs, and fails instead when that version does not arrive.
set -euo pipefail

DEPS_WAIT_SECONDS="${DEPS_WAIT_SECONDS:-900}"

# Dependency order: the SDK before the packages that depend on it.
order=(sdk react react-native nestjs cli mcp ai)

# Prints "yes" when npm has the spec (a package name, or name@version), "no" when npm
# answers E404, and fails on any other error, such as a network failure. Only stdout says
# whether the version exists; npm's warnings go to stderr.
on_npm() {
  local out err
  err=$(mktemp)
  # --prefer-online: npm's cached metadata can be minutes old, and a version published by
  # another run must be seen as soon as npm has it.
  if out=$(npm view "$1" version --json --prefer-online 2>"$err"); then
    rm -f "$err"
    if [[ -n "$out" ]]; then echo yes; else echo no; fi
  elif grep -q 'E404' "$err" || grep -q 'E404' <<<"$out"; then
    rm -f "$err"
    echo no
  else
    echo "error: npm view $1 failed:" >&2
    cat "$err" >&2
    echo "$out" >&2
    rm -f "$err"
    return 1
  fi
}

pack() {
  local paths="$1" out="$2" head path name version tag tag_commit state
  mkdir -p "$out"
  head=$(git rev-parse HEAD)
  local built_sdk=false
  for path in "${order[@]}"; do
    jq -e --arg p "$path" 'index($p) != null' <<<"$paths" >/dev/null || continue
    name=$(jq -r .name "$path/package.json")
    version=$(jq -r .version "$path/package.json")
    tag="$path-v$version"
    tag_commit=$(git rev-parse -q --verify "refs/tags/$tag^{commit}" || true)
    if [[ "$tag_commit" != "$head" ]]; then
      echo "error: tag $tag is at '${tag_commit:-nowhere}', not at the checked-out $head;" \
        "npm must get the code that was tagged." >&2
      return 1
    fi
    state=$(on_npm "$name@$version")
    if [[ "$state" == yes ]]; then
      echo "$name@$version is already on npm."
      continue
    fi
    if [[ "$built_sdk" == false ]]; then
      pnpm --filter ./sdk build
      built_sdk=true
    fi
    if [[ "$path" != sdk ]]; then pnpm --filter "./$path" build; fi
    # pnpm pack turns workspace: ranges into versions, which npm publish would not.
    (cd "$path" && pnpm pack --pack-destination "$out")
  done
  local unknown
  unknown=$(jq -r --argjson known "$(printf '%s\n' "${order[@]}" | jq -R . | jq -sc .)" \
    '.[] | select(IN($known[]) | not)' <<<"$paths")
  if [[ -n "$unknown" ]]; then
    echo "error: released folders this script does not publish: $unknown" >&2
    return 1
  fi
}

# Waits until npm has every @pingspan/* dependency and peer dependency of a tarball's
# manifest at the range the tarball names (pnpm pack wrote it from the workspace range).
# Fails when one is still missing after DEPS_WAIT_SECONDS, such as when the SDK's own
# publish run failed.
wait_for_deps() {
  local manifest="$1" spec state deadline
  deadline=$((SECONDS + DEPS_WAIT_SECONDS))
  while IFS= read -r spec; do
    [[ -n "$spec" ]] || continue
    while true; do
      # A failed npm view (network, registry error) is retried until the deadline: one
      # blip in a long wait must not fail the publish. on_npm has printed the error.
      state=$(on_npm "$spec") || state=error
      if [[ "$state" == yes ]]; then break; fi
      if ((SECONDS >= deadline)); then
        echo "error: npm still has no $spec after ${DEPS_WAIT_SECONDS}s; publish it first (its tag's run), then re-run this one." >&2
        return 1
      fi
      echo "Waiting for npm to have $spec."
      sleep 20
    done
  done < <(jq -r '[.dependencies, .peerDependencies] | map(. // {} | to_entries[]) | .[]
    | select(.key | startswith("@pingspan/")) | "\(.key)@\(.value)"' <<<"$manifest")
}

publish() {
  local dir="$1" path name file manifest version state userconfig
  # Kept out of npm's environment; given to npm only for a package's first version.
  local bootstrap_token="${NPM_BOOTSTRAP_TOKEN:-}"
  unset NPM_BOOTSTRAP_TOKEN
  for path in "${order[@]}"; do
    name="@pingspan/$path"
    file=$(find "$dir" -maxdepth 1 -type f -name "pingspan-$path-[0-9]*.tgz" | head -n 1)
    [[ -n "$file" ]] || continue
    manifest=$(tar -xOzf "$file" package/package.json)
    if [[ "$(jq -r .name <<<"$manifest")" != "$name" ]]; then
      echo "error: $file holds $(jq -r .name <<<"$manifest"), not $name" >&2
      return 1
    fi
    version=$(jq -r .version <<<"$manifest")
    state=$(on_npm "$name@$version")
    if [[ "$state" == yes ]]; then
      echo "$name@$version is already on npm."
      continue
    fi
    wait_for_deps "$manifest"
    # npm adds a trusted publisher only to a package that exists, so a package's first
    # version is published with the bootstrap token, from a config file only that npm
    # call reads. Every other publish uses trusted publishing alone, so a broken trusted
    # publisher fails instead of falling back to the token.
    userconfig=/dev/null
    state=$(on_npm "$name")
    if [[ "$state" == no ]]; then
      if [[ -z "$bootstrap_token" ]]; then
        echo "error: $name has no version on npm yet; its first version needs the NPM_BOOTSTRAP_TOKEN secret." >&2
        return 1
      fi
      userconfig=$(mktemp)
      # The trap can run after publish returns, when the local is gone: under set -u a bare
      # $userconfig there failed the release after every package had been published.
      trap 'rm -f "${userconfig:-}"' EXIT
      echo "//registry.npmjs.org/:_authToken=${bootstrap_token}" >"$userconfig"
    fi
    echo "Publishing $name@$version"
    # --provenance: trusted publishing adds it anyway; the flag also covers a first
    # version published with the bootstrap token, and fails the publish if npm can't.
    npm publish "$file" --ignore-scripts --access public --provenance --userconfig "$userconfig"
    if [[ "$userconfig" != /dev/null ]]; then rm -f "$userconfig"; fi
  done
}

case "${1:-}" in
  pack) pack "$2" "$3" ;;
  publish) publish "$2" ;;
  *)
    echo "usage: $0 pack <paths-json> <out-dir> | publish <dir>" >&2
    exit 2
    ;;
esac
