#!/usr/bin/env bash
# Check the serving contract of a deployed website origin: status codes, the 404
# page, relative redirects, security headers, caching, compression and CSP. The
# deploy workflow runs it after each deploy.
#
#   scripts/verify-website.sh https://splitbrief.b4r7.dev
#   scripts/verify-website.sh https://splitbrief-website.<subdomain>.workers.dev
set -Eeuo pipefail

if [ "$#" -ne 1 ] || [[ ! "$1" =~ ^https?://[^/]+/?$ ]]; then
  echo "Usage: $0 <origin>, for example https://splitbrief.b4r7.dev" >&2
  exit 2
fi
base="${1%/}"

headers_file="$(mktemp)"
body_file="$(mktemp)"
cleanup() {
  rm -f "${headers_file}" "${body_file}"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

echo "Checking ${base}"

failures=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() {
  printf 'FAIL  %s\n' "$1"
  failures=$((failures + 1))
}

# One GET, redirects never followed. Extra curl arguments follow the path. It
# sets status and headers (CR stripped) and writes the body to body_file. Any
# HTTP status is a response; a transport error, such as a truncated body, fails
# the check.
fetch() {
  local path="$1"
  shift
  if ! status="$(curl -sS --max-time 10 -D "${headers_file}" -o "${body_file}" \
    -w '%{http_code}' "$@" "${base}${path}")"; then
    fail "GET ${path}: transport error"
    return 1
  fi
  headers="$(tr -d '\r' < "${headers_file}")"
}

# First value of a header, matched case-insensitively.
header_value() {
  printf '%s\n' "$1" | awk -v name="$2" '
    tolower(substr($0, 1, length(name) + 1)) == tolower(name) ":" {
      value = substr($0, length(name) + 2)
      sub(/^[ \t]+/, "", value)
      sub(/[ \t]+$/, "", value)
      print value
      exit
    }'
}

# Number of lines that carry a header, matched case-insensitively.
header_count() {
  printf '%s\n' "$1" | awk -v name="$2" '
    tolower(substr($0, 1, length(name) + 1)) == tolower(name) ":" { count++ }
    END { print count + 0 }'
}

expect_status() {
  local path="$1" want="$2"
  fetch "${path}" || return 1
  if [ "${status}" = "${want}" ]; then
    pass "GET ${path} -> ${status}"
  else
    fail "GET ${path} -> ${status}, expected ${want}"
    return 1
  fi
}

# _headers joins two matching rules with a comma, so a second rule that does not
# detach Cache-Control first shows as a longer value, and a second header line
# would hide behind the first one header_value reads.
expect_cache_control() {
  local path="$1" want="$2" value count
  value="$(header_value "${headers}" Cache-Control)"
  count="$(header_count "${headers}" Cache-Control)"
  if [ "${count}" = "1" ] && [ "${value}" = "${want}" ]; then
    pass "GET ${path} Cache-Control: ${value}"
  else
    fail "GET ${path} Cache-Control is '${value}' in ${count} line(s), expected one line '${want}'"
  fi
}

for path in / /docs/ /docs/getting-started/ /sitemap.xml /robots.txt /llms.txt /favicon.svg /social.png; do
  expect_status "${path}" 200 || true
done

# A missing page and an unpublished guide both get a real 404 with the 404 page.
# The page links its assets root-absolute, so it renders at any depth.
for path in /this-page-does-not-exist/ /docs/dogfooding/; do
  expect_status "${path}" 404 || continue
  body="$(< "${body_file}")"
  if grep -qF '<title>Page not found · SPLITBRIEF</title>' <<< "${body}"; then
    pass "GET ${path} body has the 404 title"
  else
    fail "GET ${path} body has no '<title>Page not found · SPLITBRIEF</title>'"
  fi
  if grep -qF 'class="not-found-page"' <<< "${body}"; then
    pass "GET ${path} body has class=\"not-found-page\""
  else
    fail "GET ${path} body has no class=\"not-found-page\""
  fi
  relative_refs="$(grep -oE '(href|src)="(\./|\.\./)*assets/[^"]*"' <<< "${body}" || true)"
  absolute_ref="$(grep -oE '(href|src)="/assets/[^"]+"' <<< "${body}" | head -n 1 || true)"
  if [ -n "${relative_refs}" ]; then
    fail "GET ${path} 404 page has relative asset URLs: $(head -n 1 <<< "${relative_refs}")"
  elif [ -z "${absolute_ref}" ]; then
    fail "GET ${path} 404 page has no root-absolute /assets/ URL"
  else
    asset="${absolute_ref#*=\"}"
    asset="${asset%\"}"
    expect_status "${asset}" 200 || true
  fi
done

# A relative Location keeps the visitor on the origin they used.
expect_redirect() {
  local path="$1" want_status="$2" want="$3" location
  fetch "${path}" || return 0
  location="$(header_value "${headers}" Location)"
  if [ "${status}" != "${want_status}" ]; then
    fail "GET ${path} -> ${status}, expected ${want_status}"
  elif [[ "${location}" != /* || "${location}" == //* ]]; then
    fail "GET ${path} -> ${status} with a non-relative Location '${location}'"
  elif [ "${location}" != "${want}" ]; then
    fail "GET ${path} -> ${status} ${location}, expected ${want}"
  else
    pass "GET ${path} -> ${status} ${location}"
  fi
}

expect_redirect /docs 301 /docs/
expect_redirect /index.html 301 /
expect_redirect /docs/index.html 301 /docs/
expect_redirect /docs/index 301 /docs/
expect_redirect /docs/getting-started 301 /docs/getting-started/
expect_redirect /docs/getting-started/index.html 301 /docs/getting-started/
# html_handling serves 404.html at /404 and redirects the file name there.
expect_redirect /404.html 307 /404

for path in / /docs /this-page-does-not-exist/; do
  fetch "${path}" || continue
  for check in \
    'X-Content-Type-Options=nosniff' \
    'X-Frame-Options=DENY' \
    'Referrer-Policy=' \
    'Strict-Transport-Security=' \
    'Content-Security-Policy=' \
    'Permissions-Policy='; do
    name="${check%%=*}"
    want="${check#*=}"
    value="$(header_value "${headers}" "${name}")"
    if [ -z "${value}" ]; then
      fail "GET ${path} (${status}) has no ${name}"
    elif [ -n "${want}" ] && [ "$(tr '[:upper:]' '[:lower:]' <<< "${value}")" != "$(tr '[:upper:]' '[:lower:]' <<< "${want}")" ]; then
      fail "GET ${path} (${status}) ${name} is '${value}', expected '${want}'"
    else
      pass "GET ${path} (${status}) ${name}: ${value}"
    fi
  done
done

for path in / /docs/getting-started/; do
  fetch "${path}" || continue
  expect_cache_control "${path}" "public, max-age=0, must-revalidate"
done

# The deploy workflow polls /build-id, so no cache may keep an old identity.
if expect_status /build-id 200; then
  expect_cache_control /build-id "no-store"
  value="$(header_value "${headers}" Content-Type)"
  if [ "${value}" = "text/plain; charset=utf-8" ]; then
    pass "GET /build-id Content-Type: ${value}"
  else
    fail "GET /build-id Content-Type is '${value}', expected 'text/plain; charset=utf-8'"
  fi
fi

landing=""
csp=""
if fetch /; then
  landing="$(< "${body_file}")"
  csp="$(header_value "${headers}" Content-Security-Policy)"
fi
asset="$(grep -oE '(href|src)="(\./|/)?assets/[^"]+"' <<< "${landing}" | head -n 1 || true)"
if [ -z "${asset}" ]; then
  fail "GET / links no hashed asset under assets/"
else
  asset="${asset#*=\"}"
  asset="${asset%\"}"
  asset="/assets/${asset#*assets/}"
  if fetch "${asset}"; then
    expect_cache_control "${asset}" "public, max-age=31536000, immutable"
  fi
fi

# --compressed asks for every encoding curl supports and decodes the body, so a
# broken stream is a transport error. The edge picks gzip, br or zstd.
for path in / /docs/getting-started/; do
  fetch "${path}" --compressed || continue
  value="$(header_value "${headers}" Content-Encoding)"
  case "${value}" in
    gzip | br | zstd) pass "GET ${path} Content-Encoding: ${value}" ;;
    *) fail "GET ${path} Content-Encoding is '${value}', expected gzip, br or zstd" ;;
  esac
done

# script-src 'self' blocks inline scripts. A JSON-LD block is data, not a script,
# so the CSP neither runs nor blocks it; any other inline script would break.
script_src="$(grep -oE "script-src[^;]*" <<< "${csp}" | head -n 1 || true)"
if [ "${script_src}" = "script-src 'self'" ]; then
  pass "CSP ${script_src}"
else
  fail "CSP script-src is '${script_src}', expected \"script-src 'self'\""
fi
landing_flat="$(tr '\n' ' ' <<< "${landing}")"
script_tags="$(grep -oiE '<script[^>]*>' <<< "${landing_flat}" || true)"
if grep -qiE 'type="application/ld\+json"' <<< "${script_tags}"; then
  pass "GET / has a <script type=\"application/ld+json\"> block"
else
  fail "GET / has no <script type=\"application/ld+json\"> block"
fi
inline_executable=0
while IFS= read -r tag_html; do
  [ -n "${tag_html}" ] || continue
  if grep -qiE '[[:space:]]src=' <<< "${tag_html}"; then
    continue
  fi
  if ! grep -qiE 'type="application/ld\+json"' <<< "${tag_html}"; then
    fail "GET / has an inline executable script: ${tag_html}"
    inline_executable=1
  fi
done <<< "${script_tags}"
if [ "${inline_executable}" -eq 0 ]; then
  pass "GET / inline scripts are JSON-LD data blocks only"
fi

if [ "${failures}" -gt 0 ]; then
  echo "${failures} check(s) failed."
  exit 1
fi
echo "All checks passed."
