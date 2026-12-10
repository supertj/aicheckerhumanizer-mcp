// pliego-tfg: Trabajo Fin de Grado o Fin de Máster en español,
// sin atarse a ninguna universidad concreta.
//
// Uso:
//   #import "@preview/pliego-tfg:0.1.0": tfg, anexos
//   #show: tfg.with(titulo: [...], autor: "...", ...)
//   ...capítulos...
//   #bibliography("referencias.bib")
//   #show: anexos
//   ...anexos...

#let _meses = (
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
)

// Textos fijos. Se pueden cambiar uno a uno con el parámetro `etiquetas`,
// porque cada universidad (y cada país) los llama de una forma.
#let _etiquetas-por-defecto = (
  autor: auto, // "Autor/a"
  tutores: auto, // "Tutor/a" con una persona, "Tutores" con varias
  curso: "Curso académico",
  resumen: "Resumen",
  palabras-clave: "Palabras clave",
  abstract: "Abstract",
  keywords: "Keywords",
  agradecimientos: "Agradecimientos",
  declaracion: "Declaración de autoría",
  indice: "Índice",
  indice-figuras: "Índice de figuras",
  indice-tablas: "Índice de tablas",
  capitulo: "Capítulo",
  seccion: "Sección",
  anexo: "Anexo",
  referencias: "Referencias",
)

// Marca si ya estamos en los anexos: cambia la numeración de capítulos
// (A, B, C...) y lo que se escribe encima del título y en la cabecera.
#let _en-anexos = state("pliego-tfg-en-anexos", false)

// Guarda la configuración que `anexos` necesita (etiquetas y si los
// títulos van numerados) para no tener que pasársela otra vez.
#let _config = state("pliego-tfg-config", (etiquetas: _etiquetas-por-defecto, numerar-titulos: true))

#let _fecha-larga(fecha) = {
  if type(fecha) == datetime {
    [#_meses.at(fecha.month() - 1) de #fecha.year()]
  } else {
    fecha
  }
}

// Número del capítulo en curso tal como se escribe: "3" o, en anexos, "B".
// Necesita contexto.
#let _numero-capitulo() = {
  let n = counter(heading).get().first()
  if _en-anexos.get() { numbering("A", n) } else { str(n) }
}

// Numeración de figuras, tablas y ecuaciones por capítulo (2.1, 2.2...),
// que es lo habitual en los TFG y facilita encontrar la figura citada.
#let _numerar-por-capitulo(formato) = (..numeros) => {
  let n = numeros.pos().last()
  formato.replace("#", _numero-capitulo() + "." + str(n))
}

// Lista de nombres para la portada: "A", "A y B", "A, B y C".
#let _unir-nombres(nombres) = {
  if type(nombres) != array { return nombres }
  if nombres.len() <= 1 { return nombres.join() }
  nombres.slice(0, -1).join(", ") + " y " + nombres.last()
}

#let _portada(
  titulo: none,
  subtitulo: none,
  autor: none,
  tutores: (),
  tipo: none,
  titulacion: none,
  centro: none,
  universidad: none,
  departamento: none,
  logo: none,
  curso: none,
  lugar: none,
  fecha: none,
  etiquetas: (:),
) = {
  set align(center)
  set par(first-line-indent: 0pt, justify: false)

  if logo != none {
    block(logo)
    v(0.6cm)
  }
  if universidad != none {
    text(size: 1.2em, tracking: 0.06em, smallcaps(universidad))
    linebreak()
  }
  if centro != none {
    text(size: 1em, centro)
    linebreak()
  }
  if departamento != none {
    text(size: 0.9em, departamento)
  }

  v(1fr)

  if tipo != none {
    text(size: 0.95em, tracking: 0.18em, upper(tipo))
    linebreak()
  }
  if titulacion != none {
    text(style: "italic", titulacion)
  }
  v(0.8cm)
  line(length: 35%, stroke: 0.5pt)
  v(0.5cm)
  block(width: 88%, text(size: 2em, weight: "bold", hyphenate: false, titulo))
  if subtitulo != none {
    v(0.2cm)
    block(width: 80%, text(size: 1.2em, style: "italic", hyphenate: false, subtitulo))
  }
  v(0.5cm)
  line(length: 35%, stroke: 0.5pt)

  v(1.2fr)

  let lista-tutores = if type(tutores) == array { tutores } else { (tutores,) }
  let etiqueta-autor = if etiquetas.autor == auto { "Autor/a" } else { etiquetas.autor }
  let etiqueta-tutores = if etiquetas.tutores != auto {
    etiquetas.tutores
  } else if lista-tutores.len() > 1 {
    "Tutores"
  } else {
    "Tutor/a"
  }

  let filas = ()
  if autor != none {
    filas += (text(style: "italic", etiqueta-autor + ":"), _unir-nombres(autor))
  }
  if lista-tutores.len() > 0 {
    filas += (text(style: "italic", etiqueta-tutores + ":"), lista-tutores.join(linebreak()))
  }
  if filas.len() > 0 {
    grid(
      columns: 2,
      column-gutter: 0.8em,
      row-gutter: 0.7em,
      align: (right + top, left + top),
      ..filas,
    )
  }

  v(1cm)
  if curso != none {
    [#etiquetas.curso #curso]
    linebreak()
  }
  let fecha-texto = _fecha-larga(fecha)
  if lugar != none and fecha-texto != none {
    [#lugar, #fecha-texto]
  } else if lugar != none {
    lugar
  } else if fecha-texto != none {
    fecha-texto
  }
}

// Plantilla principal. Se aplica con `#show: tfg.with(...)`.
#let tfg(
  // Portada
  titulo: [Título del trabajo],
  subtitulo: none,
  autor: none,
  tutores: (),
  tipo: "Trabajo Fin de Grado",
  titulacion: none,
  centro: none,
  universidad: none,
  departamento: none,
  logo: none,
  curso: none,
  lugar: none,
  fecha: datetime.today(),
  // Si la universidad impone su propia portada, se pasa aquí completa
  // y sustituye a la que genera la plantilla.
  portada: auto,
  // Páginas previas
  declaracion: none,
  agradecimientos: none,
  resumen: none,
  palabras-clave: (),
  abstract: none,
  keywords: (),
  // auto: el índice de figuras o de tablas solo aparece si hay alguna.
  indice-figuras: auto,
  indice-tablas: auto,
  // Formato
  numerar-titulos: true,
  doble-cara: false,
  fuente: "Libertinus Serif",
  tamano-letra: 12pt,
  interlineado: 1.5,
  margenes: auto,
  idioma: "es",
  region: "es",
  estilo-referencias: "apa",
  // APA en español usa "y" en lugar de "&" entre autores
  // ("Pérez y López, 2020"). Se puede desactivar si un título lleva "&".
  conjuncion-y: true,
  etiquetas: (:),
  body,
) = {
  let etiquetas = _etiquetas-por-defecto + etiquetas

  // Metadatos del PDF. El título solo se pasa si es texto plano o contenido;
  // el autor tiene que ser texto (o una lista de textos).
  set document(
    title: titulo,
    author: if type(autor) == array { autor } else if type(autor) == str { autor } else { () },
    keywords: if type(palabras-clave) == array { palabras-clave } else { () },
  )

  // Un interlineado "1,5" de procesador de texto deja entre línea y línea
  // aproximadamente 1,15 veces el tamaño de letra por cada punto del factor.
  // Typst mide el hueco entre líneas (leading), así que se descuenta la
  // altura propia de la línea (~0,7 em).
  let hueco-lineas = calc.max(interlineado * 1.15 - 0.7, 0.3) * 1em

  let margenes-pagina = if margenes != auto {
    margenes
  } else if doble-cara {
    (top: 2.5cm, bottom: 2.5cm, inside: 3cm, outside: 2.5cm)
  } else {
    (top: 2.5cm, bottom: 2.5cm, left: 3cm, right: 2.5cm)
  }

  // Salto de página. A doble cara, cada capítulo y cada página previa
  // empiezan en página impar. Las marcas de antes y después del salto
  // permiten reconocer la página par que queda en blanco entre ambas, para
  // quitarle cabecera y número.
  let salto = {
    [#metadata("salto") <pliego-tfg-antes-salto>]
    pagebreak(weak: true, to: if doble-cara { "odd" })
    [#metadata("salto") <pliego-tfg-despues-salto>]
  }

  let en-blanco(pagina) = {
    let antes = query(<pliego-tfg-antes-salto>)
    let despues = query(<pliego-tfg-despues-salto>)
    antes.zip(despues).any(((a, d)) => (
      a.location().page() < pagina and d.location().page() > pagina
    ))
  }

  let pie = context {
    if en-blanco(here().page()) { return }
    let numero = counter(page).display()
    if doble-cara {
      align(if calc.odd(here().page()) { right } else { left }, numero)
    } else {
      align(center, numero)
    }
  }

  // Cabecera con el capítulo en curso, salvo en la página donde empieza.
  let cabecera = context {
    let pagina = here().page()
    if en-blanco(pagina) { return }
    let capitulos = query(heading.where(level: 1))
    if capitulos.any(h => h.location().page() == pagina) { return }
    let anteriores = capitulos.filter(h => h.location().page() < pagina)
    if anteriores.len() == 0 { return }
    let capitulo = anteriores.last()
    let texto = if capitulo.numbering == none {
      capitulo.body
    } else {
      let numero = numbering(capitulo.numbering, ..counter(heading).at(capitulo.location()))
      let prefijo = if _en-anexos.at(capitulo.location()) { etiquetas.anexo + " " } else { "" }
      [#prefijo#numero. #capitulo.body]
    }
    set text(size: 0.8em, style: "italic")
    let lado = if doble-cara and calc.even(pagina) { left } else { right }
    align(lado, texto)
    v(-0.55em)
    line(length: 100%, stroke: 0.4pt)
  }

  set page(
    paper: "a4",
    margin: margenes-pagina,
    numbering: none,
    header: none,
    footer: none,
  )
  set text(font: fuente, size: tamano-letra, lang: idioma, region: region)
  set par(
    justify: true,
    leading: hueco-lineas,
    spacing: hueco-lineas,
    first-line-indent: 1.25em,
  )

  // Títulos
  set heading(
    numbering: if numerar-titulos { "1.1" } else { none },
    // Al resolver el suplemento el nivel final aún no está calculado; se
    // usa el campo que se haya escrito: `depth` para los títulos con "=",
    // `level` para los creados con heading(level: ...).
    supplement: h => {
      let nivel = if h.has("level") { h.level } else if h.has("depth") { h.depth } else { 1 }
      if nivel == 1 { etiquetas.capitulo } else { etiquetas.seccion }
    },
  )
  show heading: set text(hyphenate: false)
  show heading: set par(justify: false)

  show heading.where(level: 1): it => {
    // Con títulos numerados, cada capítulo reinicia la numeración de
    // figuras, tablas, listados de código y ecuaciones (2.1, 2.2...).
    // Las figuras de tipo propio (kind: "...") se numeran de forma corrida.
    if numerar-titulos {
      counter(figure.where(kind: image)).update(0)
      counter(figure.where(kind: table)).update(0)
      counter(figure.where(kind: raw)).update(0)
      counter(math.equation).update(0)
    }

    salto
    v(2.5cm)
    set par(first-line-indent: 0pt)
    if it.numbering != none {
      context {
        let etiqueta = if _en-anexos.get() { etiquetas.anexo } else { etiquetas.capitulo }
        text(size: 1em, tracking: 0.12em, smallcaps[#etiqueta #counter(heading).display(it.numbering)])
      }
      v(0.4em)
    }
    block(text(size: 1.9em, weight: "bold", it.body))
    v(0.3em)
    line(length: 100%, stroke: 0.6pt)
    v(1.2cm)
  }
  show heading.where(level: 2): it => {
    set text(size: 1.25em, weight: "bold")
    block(above: 1.8em, below: 1em, sticky: true, {
      if it.numbering != none {
        counter(heading).display(it.numbering)
        h(0.7em)
      }
      it.body
    })
  }
  show heading.where(level: 3): it => {
    set text(size: 1.08em, weight: "bold")
    block(above: 1.5em, below: 0.9em, sticky: true, {
      if it.numbering != none {
        counter(heading).display(it.numbering)
        h(0.6em)
      }
      it.body
    })
  }
  show heading.where(level: 4): it => {
    set text(size: 1em, weight: "bold", style: "italic")
    block(above: 1.3em, below: 0.8em, sticky: true, {
      if it.numbering != none {
        counter(heading).display(it.numbering)
        h(0.6em)
      }
      it.body
    })
  }

  // Sin numeración, Typst no puede escribir «Capítulo 2» en una referencia
  // y da error. En ese caso la referencia muestra el título entre comillas
  // («Capítulo «Metodología»») y enlaza con él.
  show ref: it => {
    let destino = it.element
    if destino == none or destino.func() != heading or destino.numbering != none {
      return it
    }
    let etiqueta = if destino.level > 1 {
      etiquetas.seccion
    } else if _en-anexos.at(destino.location()) {
      etiquetas.anexo
    } else {
      etiquetas.capitulo
    }
    link(destino.location())[#etiqueta «#destino.body»]
  }

  // Figuras, tablas y ecuaciones
  // (Sin títulos numerados, la numeración es corrida: 1, 2, 3...)
  // Solo figuras, tablas y listados de código llevan el número del capítulo.
  show figure.where(kind: image): set figure(numbering: if numerar-titulos { _numerar-por-capitulo("#") } else { "1" })
  show figure.where(kind: table): set figure(numbering: if numerar-titulos { _numerar-por-capitulo("#") } else { "1" })
  show figure.where(kind: raw): set figure(numbering: if numerar-titulos { _numerar-por-capitulo("#") } else { "1" })
  set math.equation(numbering: if numerar-titulos { _numerar-por-capitulo("(#)") } else { "(1)" })
  set figure.caption(separator: [. ])
  show figure.caption: it => {
    set par(first-line-indent: 0pt, justify: false)
    // Un título colocado encima (el de las tablas) no se queda solo al pie
    // de una página: viaja con el principio de la tabla.
    block(sticky: it.position == top, {
      if it.numbering == none {
        it.body
      } else {
        [*#it.supplement #context it.counter.display(it.numbering)#it.separator*#it.body]
      }
    })
  }
  // Las tablas llevan el título encima; las figuras, debajo.
  show figure.where(kind: table): set figure.caption(position: top)
  // Una figura no se parte entre páginas; una tabla larga, sí debe poder.
  show figure.where(kind: table): set block(breakable: true)
  // Tabla de tres rayas: una arriba, otra bajo la fila de cabecera y otra
  // al final. La regla de trazo de cada celda no sabe cuántas filas hay, así
  // que la raya final se añade como `table.hline` al final de la tabla. La
  // tabla se reconstruye una sola vez: si ya termina en una raya, se deja
  // como está. Así la tabla puede seguir partiéndose entre páginas.
  set table(
    inset: (x: 0.5em, y: 0.45em),
    stroke: (_, y) => if y == 0 { (top: 1pt, bottom: 0.5pt) } else { none },
  )
  show table.cell.where(y: 0): set text(weight: "bold")
  show table: it => {
    let campos = it.fields()
    let celdas = campos.remove("children")
    let _ = campos.remove("label", default: none)
    if celdas.len() > 0 and celdas.last().func() == table.hline {
      it
    } else {
      table(..campos, ..celdas, table.hline(stroke: 1pt))
    }
  }

  // Listas y código
  set list(indent: 1em)
  set enum(indent: 1em)
  show raw.where(block: true): set text(size: 0.85em)
  show raw.where(block: true): set par(justify: false)
  show raw.where(block: true): set align(left)
  show raw.where(block: true): it => block(
    width: 100%,
    fill: luma(246),
    inset: 0.8em,
    radius: 2pt,
    it,
  )

  // Citas en bloque: sin sangría de primera línea.
  show quote.where(block: true): set par(first-line-indent: 0pt)

  // Índices: los capítulos en negrita y algo separados; las entradas de
  // los índices de figuras y tablas, que también son de nivel 1, se dejan
  // como están.
  show outline.entry.where(level: 1): it => {
    if it.element.func() == heading {
      set block(above: 1.1em)
      set text(weight: "bold")
      it
    } else {
      it
    }
  }
  set outline(indent: auto)

  // Referencias
  set bibliography(style: estilo-referencias, title: etiquetas.referencias)
  show bibliography: set par(first-line-indent: 0pt, justify: false)
  // En español va "y" sin coma donde APA pone "&". En la lista, el "&"
  // de los autores va tras una coma («Pérez, A., & López, J.») y el de
  // editores y traductores va delante de una inicial («E. Ruiz & P. Gil»).
  // Solo se cambian esas dos formas, para no tocar un "&" que forme parte de
  // un título o de una editorial («Research & development», «Baker & Co.»).
  show bibliography: it => {
    if conjuncion-y {
      show ", & ": " y "
      show regex(" & \p{Lu}\."): m => " y " + m.text.slice(3)
      it
    } else { it }
  }
  show cite: it => {
    if conjuncion-y {
      show " & ": " y "
      it
    } else { it }
  }

  _config.update((etiquetas: etiquetas, numerar-titulos: numerar-titulos))

  // --- Portada ---
  if portada == auto {
    _portada(
      titulo: titulo,
      subtitulo: subtitulo,
      autor: autor,
      tutores: tutores,
      tipo: tipo,
      titulacion: titulacion,
      centro: centro,
      universidad: universidad,
      departamento: departamento,
      logo: logo,
      curso: curso,
      lugar: lugar,
      fecha: fecha,
      etiquetas: etiquetas,
    )
  } else {
    // Una portada propia no debe contar como capítulo aunque use títulos.
    {
      set heading(numbering: none, outlined: false)
      show heading: it => block(it.body)
      portada
    }
    counter(heading).update(0)
  }

  // --- Páginas previas, numeradas en romanos ---
  // Las marcas de salto van antes de cada cambio de estilo de página para
  // que el contador se reinicie ya en la página impar.
  salto
  set page(numbering: "i", footer: pie)
  counter(page).update(1)

  let pagina-previa(titulo-seccion, contenido) = {
    heading(level: 1, numbering: none, outlined: false, titulo-seccion)
    contenido
  }

  if declaracion != none {
    pagina-previa(etiquetas.declaracion, declaracion)
  }
  if agradecimientos != none {
    pagina-previa(etiquetas.agradecimientos, agradecimientos)
  }
  if resumen != none {
    pagina-previa(etiquetas.resumen, {
      resumen
      if palabras-clave.len() > 0 {
        v(1em)
        par(first-line-indent: 0pt)[*#etiquetas.palabras-clave:* #palabras-clave.join(", ").]
      }
    })
  }
  if abstract != none {
    pagina-previa(etiquetas.abstract, {
      set text(lang: "en", region: none)
      abstract
      if keywords.len() > 0 {
        v(1em)
        par(first-line-indent: 0pt)[*#etiquetas.keywords:* #keywords.join(", ").]
      }
    })
  }

  outline(title: etiquetas.indice)

  let indice-opcional(mostrar, tipo-figura, titulo-indice) = context {
    let hay = query(figure.where(kind: tipo-figura, outlined: true)).len() > 0
    if mostrar == true or (mostrar == auto and hay) {
      outline(title: titulo-indice, target: figure.where(kind: tipo-figura))
    }
  }
  indice-opcional(indice-figuras, image, etiquetas.indice-figuras)
  indice-opcional(indice-tablas, table, etiquetas.indice-tablas)

  // --- Cuerpo, numerado en arábigos desde 1 ---
  salto
  set page(numbering: "1", header: cabecera)
  counter(page).update(1)

  body
}

// Pasa a los anexos: los capítulos que siguen se numeran A, B, C...
// y se presentan como "Anexo A", "Anexo B"... Se aplica con `#show: anexos`
// después de la bibliografía.
#let anexos(body) = {
  counter(heading).update(0)
  _en-anexos.update(true)
  context {
    let config = _config.get()
    set heading(numbering: if config.numerar-titulos { "A.1" } else { none }, supplement: config.etiquetas.anexo)
    // Sin títulos numerados, el anexo sigue llevando su letra (Anexo A),
    // pero sus apartados no llevan número.
    show heading.where(level: 1): set heading(numbering: "A")
    body
  }
}
