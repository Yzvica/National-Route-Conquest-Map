#!/usr/bin/env bash
# 地理院の道路中心線(リリース gsi-roads の gsi_NN.json.gz)がある都道府県について、
# 都道府県道のデータ(prefroads/)の抜けを OSM の道で補う。fill_from_gsi.py を都道府県ごとに呼ぶ。
#   bash scripts/gsi_fill.sh <日本か地方の .osm.pbf> <prefectures.json> <routes.json> <expressways.json> <prefroads/> <gsiのフォルダ> [--write]
# 結果の一覧は <gsiのフォルダ>/fill_NN.json
set -eu
osm="$1"; prefs_json="$2"; routes="$3"; expressways="$4"; prefroads="$5"; gsi="$6"; shift 6
here=$(cd "$(dirname "$0")" && pwd)
shopt -s nullglob
files=("$gsi"/gsi_*.json.gz)
[ ${#files[@]} -gt 0 ] || { echo "地理院のデータがないので補いません"; exit 0; }
for f in "${files[@]}"; do
  code=$(basename "$f" | sed -E 's/gsi_0?([0-9]+)\.json\.gz/\1/')
  [ -f "$prefroads/$(printf %02d "$code").json" ] || continue
  bbox=$(python3 "$here/fill_from_gsi.py" --bbox "$prefs_json" "$code")
  echo "== 都道府県 $code 範囲 $bbox"
  osmium extract -b "$bbox" "$osm" -o "$gsi/x.osm.pbf" --overwrite
  osmium tags-filter "$gsi/x.osm.pbf" w/highway -o "$gsi/hw.osm.pbf" --overwrite
  python3 "$here/fill_from_gsi.py" --gsi "$f" --osm "$gsi/hw.osm.pbf" --prefectures "$prefs_json" \
    --routes "$routes" --expressways "$expressways" --prefroads-dir "$prefroads" \
    --report "$gsi/fill_$(printf %02d "$code").json" "$@"
  # 国道の旧道(地理院では国道で、今は国道でない道)を探す。データは変えず、old_NN.json に書くだけ
  python3 "$here/fill_from_gsi.py" --kind K --gsi "$f" --osm "$gsi/hw.osm.pbf" --prefectures "$prefs_json" \
    --routes "$routes" --expressways "$expressways" --prefroads-dir "$prefroads" \
    --report "$gsi/old_$(printf %02d "$code").json"
  # 路線の途中の切れ目を、地理院の県道の線に沿ってつなぐ(試しはしない)
  python3 "$here/gsi_gap_fill.py" --pref "$code" --gsi "$f" --osm "$gsi/hw.osm.pbf" --prefroads-dir "$prefroads" \
    --routes "$routes" --expressways "$expressways" --out "$gsi/gap_$(printf %02d "$code").json" --tests 0 "$@"
  rm -f "$gsi/x.osm.pbf" "$gsi/hw.osm.pbf"
done
