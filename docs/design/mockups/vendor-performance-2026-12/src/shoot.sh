#!/usr/bin/env bash
# Screenshots of performance.html with headless Google Chrome, full page, two widths.
# Usage, from this folder:  bash shoot.sh [state ...]
# Pass one: --dump-dom reads the page height the page script writes to <html data-h>.
# Pass two: --screenshot at that height. Output: ../<nn>-<host>-<state>-<width>.png, beside the HTML.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PAGE="file://$HERE/../performance.html"
OUT="$HERE/.."
mkdir -p "$OUT"
CHROME="${CHROME:-google-chrome}"
FLAGS=(--headless=new --no-sandbox --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --virtual-time-budget=6000)

# n|host|state
SHOTS=(
  "01|vendor|default" "02|admin|default" "03|vendor|zero" "04|vendor|first" "05|vendor|small"
  "06|vendor|loading" "07|vendor|partial" "08|vendor|degraded" "09|vendor|search-on" "10|vendor|search-stale"
  "11|vendor|no-purpose" "12|vendor|long" "13|vendor|drill" "14|admin|drill" "15|vendor|noent" "16|vendor|noent-connector"
  "17|vendor|large" "18|admin|large" "19|vendor|large-more" "20|admin|large-more" "21|vendor|product"
)

shoot() {
  local num="$1" host="$2" state="$3" width="$4"
  local url="$PAGE?host=$host&state=$state&strip=0"
  local h
  h=$("$CHROME" "${FLAGS[@]}" --window-size="$width,1200" --dump-dom "$url" 2>/dev/null | grep -o 'data-h="[0-9]*"' | head -1 | grep -o '[0-9]*' || true)
  h="${h:-3000}"
  "$CHROME" "${FLAGS[@]}" --window-size="$width,$h" --screenshot="$OUT/$num-$host-$state-$width.png" "$url" >/dev/null 2>&1
  echo "$num-$host-$state-$width.png ($h px)"
}

for s in "${SHOTS[@]}"; do
  IFS='|' read -r num host state <<<"$s"
  if [ "$#" -gt 0 ] && [[ ! " $* " =~ " $state " ]]; then continue; fi
  shoot "$num" "$host" "$state" 1440
  shoot "$num" "$host" "$state" 390
done
