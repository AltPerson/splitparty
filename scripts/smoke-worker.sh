#!/usr/bin/env bash
set -euo pipefail

base_url=http://127.0.0.1:4173
temp_dir=$(mktemp -d)
NO_COLOR=1 node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4173 --strictPort > "$temp_dir/preview.log" 2>&1 &
preview_pid=$!

cleanup() {
  local result=$?
  trap - EXIT
  kill "$preview_pid" 2>/dev/null || true
  wait "$preview_pid" 2>/dev/null || true
  if (( result != 0 )); then
    cat "$temp_dir/preview.log" >&2
  fi
  rm -rf -- "$temp_dir"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for (( attempt = 0; attempt < 30; attempt++ )); do
  if ! kill -0 "$preview_pid" 2>/dev/null; then
    echo 'Vite preview exited before becoming ready.' >&2
    exit 1
  fi
  # A response from an existing listener must not satisfy readiness before Vite binds.
  if grep -Fq "$base_url/" "$temp_dir/preview.log" &&
    curl --silent --fail --max-time 1 "$base_url/api/health" -o /dev/null; then
    break
  fi
  sleep 1
done
if (( attempt == 30 )); then
  echo 'Vite preview did not become ready.' >&2
  exit 1
fi

request() {
  local method=$1 route=$2 expected_status=$3 status
  shift 3
  status=$(curl --silent --show-error --max-time 5 --request "$method" \
    --output "$temp_dir/body" --dump-header "$temp_dir/headers" \
    --write-out '%{http_code}' "$@" "$base_url$route")
  if [[ $status != "$expected_status" ]]; then
    printf '%s %s returned %s, expected %s\n' "$method" "$route" "$status" "$expected_status" >&2
    exit 1
  fi
}

expect_json() {
  grep -qi '^content-type: application/json' "$temp_dir/headers"
  node -e 'const fs = require("node:fs"); require("node:assert/strict").deepEqual(
    JSON.parse(fs.readFileSync(process.argv[1], "utf8")), JSON.parse(process.argv[2])
  )' "$temp_dir/body" "$1"
}

expect_page_title() {
  grep -q '<title>SplitParty — спільні витрати з друзями</title>' "$temp_dir/body"
}

request GET / 200
grep -qi '^content-type: text/html' "$temp_dir/headers"
expect_page_title
grep -qi "^content-security-policy: .*manifest-src 'self'" "$temp_dir/headers"
request GET /join 200 --header 'Sec-Fetch-Mode: navigate'
expect_page_title
grep -qi '^referrer-policy: no-referrer' "$temp_dir/headers"
grep -qi "^content-security-policy: .*script-src 'self'" "$temp_dir/headers"
if [[ ${1:-} == --public ]]; then
  # Use crawler-style requests without browser navigation headers.
  for route in '/join?lang=en' '/join?lang=uk' '/join' '/join?lang=fr' '/join?lang=en&lang=uk' '/join?lang=en'; do
    locale=uk_UA
    [[ "$route" != '/join?lang=en' ]] || locale=en_GB
    request GET "$route" 200 --header 'If-None-Match: *'
    grep -qi '^content-type: text/html' "$temp_dir/headers"
    grep -qi '^cache-control: no-store' "$temp_dir/headers"
    grep -qi '^referrer-policy: no-referrer' "$temp_dir/headers"
    grep -qi "^content-security-policy: .*script-src 'self'" "$temp_dir/headers"
    node --input-type=module - "$temp_dir/body" "$locale" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const html = readFileSync(process.argv[2], 'utf8')
const locale = process.argv[3]
const en = locale === 'en_GB'
function matchOnly(pattern, expected) {
  const matches = [...html.matchAll(pattern)]
  assert.equal(matches.length, 1, String(pattern))
  assert.equal(matches[0][1], expected)
}
const tag = (name, value, key = 'property') => matchOnly(new RegExp('<meta ' + key + '="' + name + '" content="([^"]*)"', 'g'), value)
const title = en ? 'SplitParty — shared expenses with friends' : 'SplitParty — спільні витрати з друзями'
const description = en ? 'Create a room, add shared expenses and see who owes whom.' : 'Створи кімнату, додай спільні витрати й дізнайся, хто кому скільки переказує.'
matchOnly(/<title>([^<]*)<\/title>/g, title)
tag('description', description, 'name')
tag('og:title', title)
tag('og:description', description)
tag('og:locale', locale)
tag('og:site_name', 'SplitParty')
tag('og:image', new URL('/brand/link-preview.jpg', process.env.SPLITPARTY_PUBLIC_ORIGIN).href)
tag('og:image:width', '1200')
tag('og:image:height', '630')
tag('og:image:alt', en ? 'Friends chatting around a table' : 'Друзі спілкуються за столом')
assert.doesNotMatch(html, /property="og:url"/)
assert.match(html, /<script type="module"[^>]*src="\/assets\/[^"]+"/)
JS
  done
  request GET /brand/link-preview.jpg 200
  grep -qi '^content-type: image/jpeg' "$temp_dir/headers"
  echo 'Public invitation preview smoke passed for both locales, legacy and invalid queries.'
fi
for path in /recover /connect; do
  request GET "$path" 200 --header 'Sec-Fetch-Mode: navigate'
  expect_page_title
  grep -qi '^cache-control: no-store' "$temp_dir/headers"
  grep -qi '^referrer-policy: no-referrer' "$temp_dir/headers"
  grep -qi "^content-security-policy: .*script-src 'self'.*frame-ancestors 'none'" "$temp_dir/headers"
done
request GET /rooms/00000000-0000-0000-0000-000000000001 200 --header 'Sec-Fetch-Mode: navigate'
expect_page_title
request GET /api/health 200
expect_json '{"status":"ok"}'
request GET /api/unknown 404 --header 'Sec-Fetch-Mode: navigate'
expect_json '{"error":"Not found"}'
request POST /api/health 405
tr -d '\r' < "$temp_dir/headers" | grep -qi '^allow: GET$'
echo 'Worker HTTP smoke passed for SPA entry routes, invitation headers, API health, and API errors.'
