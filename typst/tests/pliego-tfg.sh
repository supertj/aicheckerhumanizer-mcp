#!/usr/bin/env bash
# Regression checks for typst/pliego-tfg. Run from anywhere:
#   bash typst/tests/pliego-tfg.sh
# Needs the `typst` CLI (0.15 or newer). Uses a throwaway package directory so
# the checks run against the working copy, not a published version.
set -euo pipefail

package_dir="$(cd "$(dirname "$0")/../pliego-tfg" && pwd)"
version="$(sed -n 's/^version = "\(.*\)"/\1/p' "$package_dir/typst.toml")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/packages/preview/pliego-tfg"
ln -s "$package_dir" "$work/packages/preview/pliego-tfg/$version"
pkg=(--package-path "$work/packages")

fail() { echo "FAIL: $*" >&2; exit 1; }
# Evaluates a Typst expression against a compiled document and prints JSON.
evaluate() { typst eval "${pkg[@]}" --in "$1" "$2"; }

# 1. A project created with `typst init` compiles as is.
(cd "$work" && typst init "${pkg[@]}" "@preview/pliego-tfg:$version" proyecto >/dev/null)
typst compile "${pkg[@]}" "$work/proyecto/main.typ" "$work/proyecto.pdf"
echo "ok: typst init + compile"

# 2. The starter also compiles with unnumbered titles (its @cap-... references
#    must still resolve) and double-sided printing.
for option in "numerar-titulos: false," "doble-cara: true,"; do
  sed "s/^#show: tfg.with(/#show: tfg.with(\n  $option/" "$work/proyecto/main.typ" > "$work/proyecto/variante.typ"
  typst compile "${pkg[@]}" "$work/proyecto/variante.typ" "$work/variante.pdf"
  echo "ok: starter with $option"
done

cp "$work/proyecto/referencias.bib" "$work/"

# 3. A long table keeps every row and breaks across pages.
cat > "$work/tabla.typ" <<TYP
#import "@preview/pliego-tfg:$version": tfg
#show: tfg.with(titulo: [Tabla larga])
= Datos
#figure(
  table(
    columns: 2,
    table.header[N][Valor],
    ..range(1, 121).map(n => ([#n], [#metadata(n) <fila>valor])).flatten(),
  ),
  caption: [Tabla larga],
)
TYP
typst compile "${pkg[@]}" "$work/tabla.typ" "$work/tabla.pdf"
rows="$(evaluate "$work/tabla.typ" 'query(<fila>).len()')"
[[ "$rows" == "120" ]] || fail "long table: expected 120 rows, found $rows"
# A table that cannot break (for example, wrapped in a box) would sit on one
# page with its last rows cut off; 120 rows need at least three pages.
pages="$(evaluate "$work/tabla.typ" 'query(<fila>).map(m => m.location().page()).dedup().len()')"
(( pages >= 3 )) || fail "long table: rows span $pages page(s), expected 3 or more"
echo "ok: long table keeps $rows rows over $pages pages"

# 4. A custom cover with its own heading does not become chapter 1, and
#    unnumbered titles still allow references to chapters and appendices.
cat > "$work/portada.typ" <<TYP
#import "@preview/pliego-tfg:$version": tfg, anexos
#show: tfg.with(
  portada: [= Portada oficial],
  numerar-titulos: false,
)
= Primero <primero>
Véase @primero y @anexo.
#figure(rect(), caption: [Una figura]) <f1>
= Segundo
#figure(rect(), caption: [Otra figura]) <f2>
#show: anexos
= Material <anexo>
TYP
typst compile "${pkg[@]}" "$work/portada.typ" "$work/portada.pdf"
outlined="$(evaluate "$work/portada.typ" 'query(heading.where(outlined: true)).map(h => h.body.text).join("|")')"
[[ "$outlined" == '"Primero|Segundo|Material"' ]] || fail "custom cover: outlined headings are $outlined"
figures="$(evaluate "$work/portada.typ" 'query(figure).map(f => f.counter.at(f.location()).first())')"
[[ "$figures" == "[1,2]" ]] || fail "unnumbered titles: figure numbers are $figures, expected (1, 2)"
echo "ok: custom cover and unnumbered references"

echo "all checks passed"
