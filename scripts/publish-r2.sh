#!/usr/bin/env bash
# Publishes pack.mjs's files to the private bucket cce-map-data (2026-12-22). Run by the weekly workflow on a green
# build only, after the data branch is published.
#
#   scripts/publish-r2.sh /tmp/pack
#
# Needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (the bucket's own Object Read & Write token, from the repository
# secrets) and R2_ENDPOINT. Never prints them (no `set -x` here).
#
# Order, so the app never reads a pointer to a file that is not fully there and checked:
#   1. every layer's packed file goes up under <layer>/<state>/<extract date>.pmtiles. A key that is already there is
#      never overwritten: the same bytes are left alone, different bytes stop the publish;
#   2. each file is read back from the bucket and its SHA-256 compared with the one pack.mjs computed;
#   3. only then each layer's current.json moves, with the pointer it replaces kept in it as `previous` (rollback is
#      moving it back). Nothing in the bucket is deleted.
set -euo pipefail
DEST="${1:?usage: publish-r2.sh <pack folder>}"
BUCKET="${MAP_DATA_BUCKET:-cce-map-data}"
: "${R2_ENDPOINT:?R2_ENDPOINT is not set}"
: "${AWS_ACCESS_KEY_ID:?the upload key is not set}"
: "${AWS_SECRET_ACCESS_KEY:?the upload key is not set}"
export AWS_DEFAULT_REGION=auto AWS_EC2_METADATA_DISABLED=true
# The bucket's S3 API takes no extra checksums the newer CLI adds by default.
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
s3() { aws --endpoint-url "$R2_ENDPOINT" "$@"; }
exists() { s3 s3api head-object --bucket "$BUCKET" --key "$1" >/dev/null 2>&1; }
TMP="$(mktemp -d)"

mapfile -t LAYERS < <(node -e 'for (const p of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))) console.log([p.layer, p.file, p.key, p.sha256, p.pointer].join("\t"))' "$DEST/pack.json")
[ "${#LAYERS[@]}" -gt 0 ] || { echo "pack.json lists no layers"; exit 1; }

for row in "${LAYERS[@]}"; do
  IFS=$'\t' read -r layer file key sha pointer <<<"$row"
  [ "$(sha256sum "$file" | cut -d' ' -f1)" = "$sha" ] || { echo "$key: the local file no longer matches its SHA-256"; exit 1; }
  if exists "$key"; then
    echo "$key is already in the bucket; checking it is the same file"
  else
    s3 s3 cp "$file" "s3://$BUCKET/$key" --content-type application/octet-stream --only-show-errors
    echo "uploaded $key ($(stat -c %s "$file") bytes)"
  fi
  s3 s3 cp "s3://$BUCKET/$key" "$TMP/readback" --only-show-errors
  got="$(sha256sum "$TMP/readback" | cut -d' ' -f1)"
  rm -f "$TMP/readback"
  [ "$got" = "$sha" ] || { echo "$key: read back from the bucket with SHA-256 $got, expected $sha; no pointer moved"; exit 1; }
  echo "read back $key: SHA-256 matches"
done

# Every file is up and checked: move the pointers, last.
for row in "${LAYERS[@]}"; do
  IFS=$'\t' read -r layer file key sha pointer <<<"$row"
  local_ptr="$DEST/$pointer"
  if exists "$pointer"; then
    s3 s3 cp "s3://$BUCKET/$pointer" "$TMP/prev.json" --only-show-errors
    node -e 'const fs=require("fs");const [p,prev]=process.argv.slice(1);const j=JSON.parse(fs.readFileSync(p,"utf8"));let q=null;try{q=JSON.parse(fs.readFileSync(prev,"utf8"))}catch{};if(q&&q.key!==j.key)j.previous={key:q.key,sha256:q.sha256,extract:q.extract};fs.writeFileSync(p,JSON.stringify(j,null,1)+"\n")' "$local_ptr" "$TMP/prev.json"
  fi
  s3 s3 cp "$local_ptr" "s3://$BUCKET/$pointer" --content-type application/json --cache-control no-store --only-show-errors
  s3 s3 cp "s3://$BUCKET/$pointer" "$TMP/ptr.json" --only-show-errors
  cmp -s "$local_ptr" "$TMP/ptr.json" || { echo "$pointer did not read back as written"; exit 1; }
  echo "pointer $pointer -> $key"
done

echo "In the bucket now:"
s3 s3 ls "s3://$BUCKET" --recursive
rm -rf "$TMP"
