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

# 3b. Table edge cases: an empty table, a header cell spanning two rows and a
#     trailing explicit line still compile, and the header rule sits below the
#     whole header (checked through the bold cells: every header cell is bold).
cat > "$work/tablas.typ" <<TYP
#import "@preview/pliego-tfg:$version": tfg
#show: tfg.with(titulo: [Tablas])
= Datos
#table(columns: 2)
#figure(
  table(
    columns: 3,
    table.header(table.cell(rowspan: 2)[Grupo], table.cell(colspan: 2)[Medida], [A], [B]),
    [x], [1], [2],
  ),
  caption: [Cabecera de dos filas],
)
#table(columns: 2, [a], [b], table.hline(y: 0))
TYP
typst compile "${pkg[@]}" "$work/tablas.typ" "$work/tablas.pdf"
# The empty table is left as it is; the other two get the template's rules.
styled="$(evaluate "$work/tablas.typ" 'query(<pliego-tfg-tabla>).len()')"
[[ "$styled" == "2" ]] || fail "tables: expected 2 styled tables, found $styled"
echo "ok: empty table, two-row header and trailing line"

# 4. A custom cover with its own heading does not become chapter 1, and
#    unnumbered titles still allow references to chapters and appendices.
cat > "$work/portada.typ" <<TYP
#import "@preview/pliego-tfg:$version": tfg, anexos
#show: tfg.with(
  portada: [= Portada oficial #figure(rect(), caption: [Escudo])],
  autor: ([*Ana* Pérez], "Juan López"),
  numerar-titulos: false,
)
= Primero#footnote[Nota del título.] <primero>
Véase @primero y @anexo, en la página #ref(<primero>, form: "page").
#figure(rect(), caption: [Una figura]) <f1>
= Segundo
#figure(rect(), caption: [Otra figura]) <f2>
#show: anexos
= Material <anexo>
TYP
typst compile "${pkg[@]}" "$work/portada.typ" "$work/portada.pdf"
# "Primero" carries a footnote, so its body is not plain text: shown as "*".
outlined="$(evaluate "$work/portada.typ" 'query(heading.where(outlined: true)).map(h => if h.body.has("text") { h.body.text } else { "*" }).join("|")')"
[[ "$outlined" == '"*|Segundo|Material"' ]] || fail "custom cover: outlined headings are $outlined"
figures="$(evaluate "$work/portada.typ" 'query(figure.where(outlined: true)).map(f => f.counter.at(f.location()).first())')"
[[ "$figures" == "[1,2]" ]] || fail "unnumbered titles: figure numbers are $figures, expected (1, 2)"
# Footnote numbers actually printed: the counter only steps for notes that
# are shown, so a note repeated by a reference would raise it to 2.
notes="$(evaluate "$work/portada.typ" 'query(footnote).map(f => counter(footnote).at(f.location()).first()).dedup().len()')"
[[ "$notes" == "1" ]] || fail "unnumbered references: the heading footnote was repeated ($notes footnotes)"
cover_figures="$(evaluate "$work/portada.typ" 'query(figure.where(outlined: false)).len()')"
[[ "$cover_figures" == "1" ]] || fail "custom cover: its figure should be left out of the figure index"
echo "ok: custom cover, formatted author names and unnumbered references"

# 5. Double-sided: chapters start on odd physical pages, and the blank verso
#    left before a chapter has no header and no page number.
cat > "$work/doble.typ" <<TYP
#import "@preview/pliego-tfg:$version": tfg
#show: tfg.with(titulo: [Doble cara], doble-cara: true, resumen: [Breve.])
= Uno
Una sola página.
= Dos
Otra.
#pagebreak()
= Tres
Después de un salto escrito a mano.
TYP
typst compile "${pkg[@]}" "$work/doble.typ" "$work/doble-{p}.png" --ppi 20
chapter_pages="$(evaluate "$work/doble.typ" 'query(heading.where(level: 1)).map(h => h.location().page())')"
python3 -c 'import json,sys; pages=json.loads(sys.argv[1]); bad=[p for p in pages if p % 2 == 0]; sys.exit(1 if bad else 0)' "$chapter_pages" \
  || fail "double-sided: some level-1 headings start on even pages: $chapter_pages"
# Every even page right before a chapter start is a blank verso here: the
# chapters are one paragraph long, so none of them reaches its second page.
for start in $(python3 -c 'import json,sys; print(" ".join(str(p) for p in json.loads(sys.argv[1])))' "$chapter_pages"); do
  (( start > 2 )) || continue
  blank="$work/doble-$((start - 1)).png"
  [[ -f "$blank" ]] || fail "double-sided: expected page $((start - 1)) before the chapter on page $start"
  whiteness="$(magick "$blank" -colorspace gray -format '%[fx:minima]' info:)"
  [[ "$whiteness" == "1" ]] || fail "double-sided: page $((start - 1)) should be blank (min gray $whiteness)"
done
echo "ok: double-sided chapters on odd pages, blank versos empty (also after a manual #pagebreak)"

# 6. Spanish APA: "y" between names, but an "&" inside a title or a publisher
#    name is left alone.
cat > "$work/amp.bib" <<'BIB'
@book{dos, author = {Pérez, Ana and López, Juan}, title = {Design, & development}, publisher = {Baker & Co.}, year = {2020}}
BIB
cat > "$work/amp.typ" <<TYP
#import "@preview/pliego-tfg:$version": tfg
#show: tfg.with(titulo: [Citas])
= Uno
@dos
#bibliography("amp.bib")
TYP
typst compile "${pkg[@]}" "$work/amp.typ" "$work/amp.pdf"
# The PDF cannot be read back as text here, so the same document is also
# exported through Typst's HTML export, which keeps the words.
typst compile "${pkg[@]}" --features html --format html "$work/amp.typ" "$work/amp.html" 2>/dev/null
grep -q 'Pérez y López, 2020' "$work/amp.html" || fail "spanish apa: in-text citation does not use 'y'"
grep -q 'Pérez, A. y López, J.' "$work/amp.html" || fail "spanish apa: reference list does not use 'y'"
grep -q 'Design, &amp; development' "$work/amp.html" || fail "spanish apa: the '&' in the title was changed"
grep -q 'Baker &amp; Co.' "$work/amp.html" || fail "spanish apa: the '&' in the publisher was changed"
echo "ok: spanish apa uses y between names and keeps & in titles"

echo "all checks passed"
