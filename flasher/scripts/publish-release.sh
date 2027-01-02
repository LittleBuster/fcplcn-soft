#!/bin/bash
## @file publish-release.sh
# @brief Publish platform-specific Flasher assets for the requested version.
set -euo pipefail

version=${1:?Missing release version}
tag=${2:?Missing release tag}
assets_dir=${3:?Missing release assets directory}
repository=${GITHUB_REPOSITORY:?Missing GitHub repository}
commit=$(git rev-parse 'HEAD^{commit}')

if [[ "$tag" != "flasher-v$version" || "$version" != "$(jq -r '.version' flasher/package.json)" ]]; then
    printf 'Release version or tag does not match the checked-out application.\n' >&2
    exit 1
fi

find_release() {
    # Listing releases also finds drafts and preserves API failures as errors.
    gh api --paginate --slurp "repos/$repository/releases?per_page=100" |
        jq -c --arg tag "$tag" '[.[][] | select(.tag_name == $tag)] | first // null'
}

remote_tag_commit() {
    git ls-remote --tags origin "refs/tags/$tag" "refs/tags/$tag^{}" |
        awk '$2 ~ /\^\{\}$/ { peeled = $1; next } { direct = $1 } END { print (peeled ? peeled : direct) }'
}

verify_tag() {
    local remote
    remote=$(remote_tag_commit)
    if [[ "$remote" != "$commit" ]]; then
        printf 'Release tag %s must point to the checked-out commit %s.\n' "$tag" "$commit" >&2
        exit 1
    fi
}

release=$(find_release)
if [[ "$release" != null && "$(jq -r '.draft' <<< "$release")" == false ]]; then
    verify_tag
    printf 'Release %s is already published for this commit.\n' "$tag"
    exit 0
fi

assets=(
    "FCPLCn-Flasher-$version-mac-arm64.dmg"
    "FCPLCn-Flasher-$version-mac-x64.dmg"
    "FCPLCn-Flasher-$version-linux-arm64.AppImage"
    "FCPLCn-Flasher-$version-linux-x86_64.AppImage"
    'FCPLCn-Flasher-Portable.exe'
)
expected_count=${#assets[@]}
if [[ -f "$assets_dir/SHA256SUMS" && ! -L "$assets_dir/SHA256SUMS" ]]; then
    expected_count=$((expected_count + 1))
fi
if [[ "$(find "$assets_dir" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')" != "$expected_count" ]]; then
    printf 'Incomplete or unexpected release asset set.\n' >&2
    exit 1
fi
for asset in "${assets[@]}"; do
    [[ -f "$assets_dir/$asset" && ! -L "$assets_dir/$asset" && -s "$assets_dir/$asset" ]] || {
        printf 'Missing release asset: %s\n' "$asset" >&2
        exit 1
    }
done
(cd "$assets_dir" && sha256sum "${assets[@]}" > SHA256SUMS)
assets+=('SHA256SUMS')
paths=()
for asset in "${assets[@]}"; do
    paths+=("$assets_dir/$asset")
done

notes=$(printf 'FCPLCn Flasher %s for macOS (Intel and Apple Silicon), Linux (x64 and ARM64), and Windows (x64).

- **macOS** — Open the DMG for Apple Silicon (arm64) or Intel (x64) and drag FCPLCn Flasher to Applications. If your updater expects a ZIP file, install the DMG manually once.
- **Linux** — Make the AppImage executable and run it.
- **Windows** — Run the portable EXE.

Source commit: %s

SHA256SUMS contains the checksums of all application packages.\n' "$version" "$commit")
if [[ "$release" != null ]]; then
    # Only resume a draft created for this exact source revision.
    if [[ "$(jq -r '.body // ""' <<< "$release")" != "$notes" ]]; then
        printf 'Release draft %s belongs to a different source revision or was edited.\n' "$tag" >&2
        exit 1
    fi
fi

remote=$(remote_tag_commit)
if [[ -z "$remote" ]]; then
    git push origin "$commit:refs/tags/$tag"
fi
verify_tag

if [[ "$release" == null ]]; then
    flags=(--verify-tag --draft --target "$commit" --title "FCPLCn Flasher $version" --notes "$notes")
    if [[ "$version" == *-* ]]; then flags+=(--prerelease); fi
    gh release create "$tag" "${paths[@]}" "${flags[@]}"
else
    gh release upload "$tag" "${paths[@]}" --clobber
fi

# A successful upload can precede the draft appearing in the release list.
release=$(node "$(dirname "$0")/release.cts" wait-for-draft "$version")
if [[ "$(jq -r '.draft' <<< "$release")" != true ]]; then
    printf 'Expected an unpublished release draft.\n' >&2
    exit 1
fi
release_id=$(jq -r '.id' <<< "$release")
uploaded=$(gh api --paginate --slurp "repos/$repository/releases/$release_id/assets?per_page=100" | jq -c '[.[][]]')
if [[ "$(jq 'length' <<< "$uploaded")" != "${#assets[@]}" ]]; then
    printf 'Release draft has an unexpected number of assets.\n' >&2
    exit 1
fi
for asset in "${assets[@]}"; do
    digest=$(sha256sum "$assets_dir/$asset" | cut -d ' ' -f 1)
    size=$(wc -c < "$assets_dir/$asset" | tr -d ' ')
    jq -e --arg name "$asset" --arg digest "sha256:$digest" --argjson size "$size" \
        'any(.[]; .name == $name and .state == "uploaded" and .size == $size and .digest == $digest)' \
        <<< "$uploaded" > /dev/null || {
        printf 'Uploaded release asset did not verify: %s\n' "$asset" >&2
        exit 1
    }
done
verify_tag
gh release edit "$tag" --draft=false --verify-tag
