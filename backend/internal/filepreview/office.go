// Package filepreview extracts bounded, read-only previews from Office files.
package filepreview

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/xml"
	"errors"
	"io"
	"math"
	"path"
	"strconv"
	"strings"
	"unicode/utf8"
)

type Document struct {
	Pages     []Page `json:"pages"`
	Truncated bool   `json:"truncated"`
}

type Page struct {
	Title string     `json:"title"`
	Text  string     `json:"text,omitempty"`
	Rows  [][]string `json:"rows,omitempty"`
}

const (
	maxInput    = 4 << 20
	maxEntries  = 512
	maxPart     = 4 << 20
	maxExpanded = 16 << 20
	maxDepth    = 64
	maxNodes    = 200000 // elements and attributes retained across all parts
	maxPages    = 20
	maxRows     = 200
	maxCols     = 32
	maxOutput   = 128 << 10
	maxCell     = 4096

	schema      = "http://schemas.openxmlformats.org/"
	officeRel   = schema + "officeDocument/2006/relationships"
	contentType = "application/vnd.openxmlformats-officedocument."
)

var errOffice = errors.New("invalid, unsupported or empty Office document")

type office struct {
	Document
	parts            map[string]*zip.File
	nodes, remaining int
}

// ReadOffice supports the conventional part names of transitional OOXML only.
// Package parts are never written to disk or fetched from external locations.
func ReadOffice(data []byte, ext string) (Document, error) {
	main, kind := "", ""
	switch ext {
	case ".docx":
		main, kind = "word/document.xml", "wordprocessingml.document"
	case ".xlsx":
		main, kind = "xl/workbook.xml", "spreadsheetml.sheet"
	case ".pptx":
		main, kind = "ppt/presentation.xml", "presentationml.presentation"
	default:
		return Document{}, errOffice
	}
	if len(data) > maxInput || !bytes.HasPrefix(data, []byte("PK\x03\x04")) {
		return Document{}, errOffice
	}
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil || len(z.File) > maxEntries {
		return Document{}, errOffice
	}
	o := &office{parts: make(map[string]*zip.File), remaining: maxOutput}
	seen := make(map[string]bool)
	var expanded uint64
	for _, f := range z.File {
		name := strings.TrimSuffix(f.Name, "/")
		key := strings.ToLower(name)
		if seen[key] || !validPath(name) || f.Flags&1 != 0 || f.UncompressedSize64 > maxPart {
			return Document{}, errOffice
		}
		seen[key] = true
		expanded += f.UncompressedSize64
		if expanded > maxExpanded {
			return Document{}, errOffice
		}
		if f.Mode().IsRegular() {
			o.parts[name] = f
		}
	}
	if !o.hasMain(main, contentType+kind+".main+xml") {
		return Document{}, errOffice
	}
	switch ext {
	case ".docx":
		err = o.word(main)
	case ".xlsx":
		err = o.workbook(main)
	case ".pptx":
		err = o.slides(main)
	}
	if err != nil || len(o.Pages) == 0 {
		return Document{}, errOffice
	}
	return o.Document, nil
}

func validPath(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.HasPrefix(s, "../") && !path.IsAbs(s) && path.Clean(s) == s && !strings.ContainsAny(s, "\\:\x00?#%")
}

// Use expanded XML names, not the (arbitrary) prefixes in the file.
var namespaces = map[string]string{
	"":                                    "",
	schema + "package/2006/content-types": "ct:",
	schema + "package/2006/relationships": "rel:",
	officeRel:                             "r:",
	schema + "wordprocessingml/2006/main": "w:",
	schema + "spreadsheetml/2006/main":    "x:",
	schema + "presentationml/2006/main":   "p:",
	schema + "drawingml/2006/main":        "a:",
}

func qualified(n xml.Name) string {
	if prefix, ok := namespaces[n.Space]; ok {
		return prefix + n.Local
	}
	return "?"
}

type element struct {
	name     string
	attr     map[string]string
	children []*element
	text     string
}

func (o *office) openPart(name string) (io.ReadCloser, int64, error) {
	f := o.parts[name]
	if f == nil {
		return nil, 0, errOffice
	}
	delete(o.parts, name) // no repeated expansion of the same part
	r, err := f.Open()
	return r, int64(f.UncompressedSize64), err
}

func attributes(attrs []xml.Attr) (map[string]string, error) {
	if len(attrs) == 0 {
		return nil, nil
	}
	if len(attrs) > 128 {
		return nil, errOffice
	}
	values := make(map[string]string, len(attrs))
	for _, a := range attrs {
		if (a.Name.Space == "xmlns" || a.Name.Local == "xmlns") && len(a.Value) > 512 {
			return nil, errOffice
		}
		key := qualified(a.Name)
		if key == "?" {
			continue
		}
		if _, exists := values[key]; exists {
			return nil, errOffice
		}
		values[key] = a.Value
	}
	return values, nil
}

// A bounded tree lets us check visibility before reading a subtree, regardless
// of where its properties occur. Only literal value nodes retain character data.
func (o *office) read(name, root string) (*element, error) {
	r, size, err := o.openPart(name)
	if err != nil {
		return nil, errOffice
	}
	defer r.Close()
	b, err := io.ReadAll(io.LimitReader(r, size+1))
	if err != nil || int64(len(b)) != size {
		return nil, errOffice
	}
	d := xml.NewDecoder(bytes.NewReader(bytes.TrimPrefix(b, []byte("\xef\xbb\xbf"))))
	doc := &element{}
	stack := []*element{doc}
	var literal strings.Builder
	var rows worksheetRows
	for {
		t, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, errOffice
		}
		parent := stack[len(stack)-1]
		switch v := t.(type) {
		case xml.Directive:
			return nil, errOffice
		case xml.StartElement:
			if len(stack)+rows.skipped > maxDepth || len(v.Attr) > 128 {
				return nil, errOffice
			}
			name := qualified(v.Name)
			if root == "x:worksheet" {
				if err := rows.start(name, parent.name, v.Attr); err != nil {
					return nil, err
				}
				if rows.skipped > 0 {
					o.Truncated = true
					continue
				}
			}
			o.nodes += 1 + len(v.Attr)
			if o.nodes > maxNodes {
				return nil, errOffice
			}
			switch parent.name {
			case "w:t", "a:t", "x:t", "x:v":
				return nil, errOffice
			}
			attr, err := attributes(v.Attr)
			if err != nil {
				return nil, err
			}
			e := &element{name: name, attr: attr}
			parent.children = append(parent.children, e)
			stack = append(stack, e)
		case xml.EndElement:
			if rows.skipped > 0 {
				rows.skipped--
				continue
			}
			if literal.Len() != 0 {
				parent.text = literal.String()
				literal.Reset()
			}
			stack = stack[:len(stack)-1]
		case xml.CharData:
			switch parent.name {
			case "w:t", "a:t", "x:t", "x:v":
				literal.Write(v)
			case "":
				if len(bytes.TrimSpace(v)) != 0 {
					return nil, errOffice
				}
			}
		}
	}
	if len(doc.children) != 1 || doc.children[0].name != root {
		return nil, errOffice
	}
	return doc.children[0], nil
}

func (e *element) all(name string) []*element {
	var result []*element
	if e != nil {
		for _, c := range e.children {
			if c.name == name {
				result = append(result, c)
			}
		}
	}
	return result
}

func (e *element) one(name string) *element {
	var result *element
	if e != nil {
		for _, c := range e.children {
			if c.name == name {
				if result != nil {
					return nil
				}
				result = c
			}
		}
	}
	return result
}

func (o *office) hasMain(main, mime string) bool {
	types, err := o.read("[Content_Types].xml", "ct:Types")
	if err != nil {
		return false
	}
	found := false
	for _, part := range types.all("ct:Override") {
		if part.attr["PartName"] == "/"+main {
			if found || part.attr["ContentType"] != mime {
				return false
			}
			found = true
		}
	}
	rels, err := o.relations("_rels/.rels")
	return found && err == nil && rels.unique("officeDocument", "") == main
}

type relations map[string]*element

func (o *office) relations(name string) (relations, error) {
	root, err := o.read(name, "rel:Relationships")
	if err != nil {
		return nil, err
	}
	result := relations{}
	for _, rel := range root.all("rel:Relationship") {
		id := rel.attr["Id"]
		if id == "" || result[id] != nil {
			return nil, errOffice
		}
		result[id] = rel
	}
	return result, nil
}

func (r relations) target(id, kind, base string) string {
	rel := r[id]
	if rel == nil || rel.attr["Type"] != officeRel+"/"+kind {
		return ""
	}
	if mode := rel.attr["TargetMode"]; mode != "" && mode != "Internal" {
		return ""
	}
	s := rel.attr["Target"]
	if strings.HasPrefix(s, "/") {
		s = s[1:]
	} else {
		s = base + s
	}
	if !validPath(s) {
		return ""
	}
	return s
}

func (r relations) unique(kind, base string) string {
	var match string
	for id, rel := range r {
		if rel.attr["Type"] == officeRel+"/"+kind {
			if match != "" {
				return ""
			}
			match = id
		}
	}
	return r.target(match, kind, base)
}

func (o *office) take(s string, limit int) string {
	n := min(o.remaining, limit)
	if len(s) > n {
		o.Truncated = true
		for n > 0 && !utf8.RuneStart(s[n]) {
			n--
		}
		s = strings.Clone(s[:n])
	}
	o.remaining -= len(s)
	return s
}

func (o *office) full() bool {
	if len(o.Pages) == maxPages || o.remaining == 0 {
		o.Truncated = true
		return true
	}
	return false
}

func (o *office) addText(title, text string) {
	if text = o.take(strings.TrimSpace(text), maxOutput); text != "" {
		o.Pages = append(o.Pages, Page{Title: title, Text: text})
	}
}

func (o *office) word(main string) error {
	root, err := o.read(main, "w:document")
	body := root.one("w:body")
	if err != nil || body == nil {
		return errOffice
	}
	var text strings.Builder
	wordText(&text, body)
	o.addText("正文", text.String())
	return nil
}

// An on/off property with no explicit value is enabled.
func (e *element) wordOn() bool {
	v := e.attr["w:val"]
	return v != "false" && v != "0" && v != "off"
}

// Descend only through body content, never through deletions, move sources,
// comments, field instructions, drawing metadata or fallback representations.
func wordText(b *strings.Builder, e *element) {
content:
	for _, c := range e.children {
		switch c.name {
		case "w:tr":
			for _, props := range c.all("w:trPr") {
				for _, p := range props.children {
					if p.name == "w:del" || (p.name == "w:hidden" && p.wordOn()) {
						continue content
					}
				}
			}
			wordText(b, c)
		case "w:tbl", "w:tc", "w:ins", "w:hyperlink", "w:moveTo":
			wordText(b, c)
		case "w:sdt":
			if content := c.one("w:sdtContent"); content != nil {
				wordText(b, content)
			}
		case "w:p":
			wordText(b, c)
			b.WriteByte('\n')
		case "w:r":
			for _, props := range c.all("w:rPr") {
				for _, p := range props.children {
					if (p.name == "w:vanish" || p.name == "w:webHidden" || p.name == "w:specVanish") && p.wordOn() {
						continue content
					}
				}
			}
			for _, run := range c.children {
				switch run.name {
				case "w:t":
					b.WriteString(run.text)
				case "w:tab":
					b.WriteByte('\t')
				case "w:br", "w:cr":
					b.WriteByte('\n')
				}
			}
		}
	}
}

func (o *office) slides(main string) error {
	root, err := o.read(main, "p:presentation")
	if err != nil {
		return err
	}
	rels, err := o.relations("ppt/_rels/presentation.xml.rels")
	if err != nil {
		return err
	}
	for i, ref := range root.one("p:sldIdLst").all("p:sldId") {
		if o.full() {
			break
		}
		name := rels.target(ref.attr["r:id"], "slide", "ppt/")
		if path.Dir(name) != "ppt/slides" || path.Ext(name) != ".xml" {
			return errOffice
		}
		slide, err := o.read(name, "p:sld")
		if err != nil {
			return err
		}
		if show := slide.attr["show"]; show != "" && show != "true" && show != "1" {
			continue
		}
		tree := slide.one("p:cSld").one("p:spTree")
		if tree == nil {
			return errOffice
		}
		var b strings.Builder
		slideText(&b, tree)
		o.addText("幻灯片 "+strconv.Itoa(i+1), b.String())
	}
	return nil
}

func (e *element) hidden() bool {
	if e == nil {
		return false
	}
	v := e.attr["hidden"]
	return v != "" && v != "false" && v != "0"
}

func slideText(b *strings.Builder, tree *element) {
	for _, shape := range tree.children {
		if shape.hidden() {
			continue
		}
		switch shape.name {
		case "p:grpSp":
			if !shape.one("p:nvGrpSpPr").one("p:cNvPr").hidden() {
				slideText(b, shape)
			}
		case "p:sp":
			if !shape.one("p:nvSpPr").one("p:cNvPr").hidden() {
				slideParagraphs(b, shape.one("p:txBody"))
			}
		case "p:graphicFrame":
			if shape.one("p:nvGraphicFramePr").one("p:cNvPr").hidden() {
				continue
			}
			data := shape.one("a:graphic").one("a:graphicData")
			if data == nil || (data.attr["uri"] != "" && data.attr["uri"] != schema+"drawingml/2006/table") {
				continue
			}
			for _, row := range data.one("a:tbl").all("a:tr") {
				if row.hidden() {
					continue
				}
				for _, cell := range row.all("a:tc") {
					if !cell.hidden() {
						slideParagraphs(b, cell.one("a:txBody"))
					}
				}
			}
		}
	}
}

func slideParagraphs(b *strings.Builder, body *element) {
	for _, p := range body.all("a:p") {
		for _, run := range p.children {
			switch run.name {
			case "a:br":
				b.WriteByte('\n')
			case "a:r", "a:fld":
				if t := run.one("a:t"); t != nil {
					b.WriteString(t.text)
				}
			}
		}
		b.WriteByte('\n')
	}
}

func (o *office) workbook(main string) error {
	book, err := o.read(main, "x:workbook")
	if err != nil {
		return err
	}
	rels, err := o.relations("xl/_rels/workbook.xml.rels")
	if err != nil {
		return err
	}
	var shared []string
	if name := rels.unique("sharedStrings", "xl/"); name == "xl/sharedStrings.xml" {
		shared, err = o.sharedStrings(name)
		if err != nil {
			return err
		}
	}
	seen := map[string]bool{}
	for _, sheet := range book.one("x:sheets").all("x:sheet") {
		id := sheet.attr["r:id"]
		kind := "worksheet"
		if rel := rels[id]; rel != nil && rel.attr["Type"] == officeRel+"/chartsheet" {
			kind = "chartsheet"
		}
		name := rels.target(id, kind, "xl/")
		if seen[name] || path.Dir(name) != "xl/"+kind+"s" || path.Ext(name) != ".xml" || o.parts[name] == nil {
			return errOffice
		}
		seen[name] = true
		switch sheet.attr["state"] {
		case "hidden", "veryHidden":
			continue
		case "", "visible":
		default:
			return errOffice
		}
		if kind == "chartsheet" {
			if _, err := o.read(name, "x:chartsheet"); err != nil {
				return err
			}
			o.Truncated = true
			continue
		}
		if o.full() {
			break
		}
		title := sheet.attr["name"]
		if strings.TrimSpace(title) == "" || len(title) > 128 {
			return errOffice
		}
		root, err := o.read(name, "x:worksheet")
		if err != nil {
			return err
		}
		if err := o.sheet(root, title, shared); err != nil {
			return err
		}
	}
	return nil
}

// Sheet cells can reference any index, including empty items. Retain just
// their text, bounded by the part size and an independent index count cap.
func (o *office) sharedStrings(name string) ([]string, error) {
	r, size, err := o.openPart(name)
	if err != nil {
		return nil, errOffice
	}
	defer r.Close()
	// Read through EOF, not just </sst>, so archive/zip verifies the CRC.
	limited := &io.LimitedReader{R: r, N: size + 1}
	// Strip only a leading BOM, before XML normalizes CRLF in character data.
	input := bufio.NewReader(limited)
	prefix, err := input.Peek(3)
	if err != nil {
		return nil, errOffice
	}
	if bytes.Equal(prefix, []byte("\xef\xbb\xbf")) {
		input.Discard(3) // Peek already buffered all three bytes.
	}
	d := xml.NewDecoder(input)
	var stack, items []string
	var text strings.Builder
	var seenRoot bool
	for {
		t, err := d.Token()
		if err == io.EOF && seenRoot && len(stack) == 0 && limited.N == 1 {
			return items, nil
		}
		if err != nil {
			return nil, errOffice
		}
		depth := len(stack)
		switch v := t.(type) {
		case xml.Directive:
			return nil, errOffice
		case xml.StartElement:
			if depth >= maxDepth || (depth > 0 && stack[depth-1] == "x:t") {
				return nil, errOffice
			}
			if _, err := attributes(v.Attr); err != nil {
				return nil, err
			}
			tag := qualified(v.Name)
			if depth == 0 {
				if seenRoot || tag != "x:sst" {
					return nil, errOffice
				}
				seenRoot = true
			}
			stack = append(stack, tag)
		case xml.EndElement:
			if depth == 2 && stack[1] == "x:si" {
				if len(items) == maxNodes {
					return nil, errOffice
				}
				items = append(items, text.String())
				text.Reset()
			}
			stack = stack[:depth-1]
		case xml.CharData:
			if depth == 0 {
				if len(bytes.TrimSpace(v)) != 0 {
					return nil, errOffice
				}
			} else if depth >= 3 && stack[1] == "x:si" && stack[depth-1] == "x:t" &&
				(depth == 3 || (depth == 4 && stack[2] == "x:r")) {
				text.Write(v)
			}
		}
	}
}

// Do not include phonetic annotations from rPh.
func richText(item *element) string {
	var b strings.Builder
	for _, c := range item.children {
		if c.name == "x:r" {
			c = c.one("x:t")
		}
		if c != nil && c.name == "x:t" {
			b.WriteString(c.text)
		}
	}
	return b.String()
}

// Stop building the tree at the row limit. Still consume XML tokens through
// EOF to check nesting, row order and misplaced visibility declarations.
type worksheetRows struct {
	dataSeen bool
	last     int
	skipped  int // depth within an omitted row, zero while retaining nodes
	col      int // last cell in an omitted row
}

func (rows *worksheetRows) start(name, parent string, attrs []xml.Attr) error {
	var ref string
	if name == "x:row" || (name == "x:c" && rows.skipped != 0) {
		for _, a := range attrs {
			if a.Name.Space == "" && a.Name.Local == "r" {
				if ref != "" || a.Value == "" {
					return errOffice
				}
				ref = a.Value
			}
		}
	}
	switch name {
	case "x:sheetFormatPr", "x:cols":
		if rows.dataSeen || parent != "x:worksheet" {
			return errOffice
		}
	case "x:col":
		if parent != "x:cols" {
			return errOffice
		}
	case "x:sheetData":
		if rows.dataSeen || parent != "x:worksheet" {
			return errOffice
		}
		rows.dataSeen = true
	case "x:row":
		if parent != "x:sheetData" || rows.skipped != 0 {
			return errOffice
		}
		n := rows.last + 1
		if ref != "" {
			n, _ = strconv.Atoi(ref)
		}
		if n <= rows.last || n > 1048576 {
			return errOffice
		}
		rows.last, rows.col = n, 0
	case "x:c":
		if (rows.skipped == 0 && parent != "x:row") || rows.skipped > 1 {
			return errOffice
		}
		if rows.skipped == 1 {
			rows.col = nextColumn(ref, rows.last, rows.col)
			if rows.col == 0 {
				return errOffice
			}
		}
	}
	if rows.skipped > 0 || (name == "x:row" && rows.last > maxRows) {
		rows.skipped++
	}
	return nil
}

func (o *office) sheet(root *element, title string, shared []string) error {
	data := root.one("x:sheetData")
	if data == nil {
		return errOffice
	}
	for _, format := range root.all("x:sheetFormatPr") {
		if v := format.attr["zeroHeight"]; (v != "" && v != "false" && v != "0") || zeroSize(format.attr["defaultRowHeight"]) || zeroSize(format.attr["defaultColWidth"]) {
			return errOffice
		}
	}
	var hidden [maxCols + 1]bool
	for _, cols := range root.all("x:cols") {
		for _, col := range cols.all("x:col") {
			lo, err1 := strconv.Atoi(col.attr["min"])
			hi, err2 := strconv.Atoi(col.attr["max"])
			if err1 != nil || err2 != nil || lo < 1 || hi < lo || hi > 16384 {
				return errOffice
			}
			if col.hidden() || zeroSize(col.attr["width"]) {
				for i := lo; i <= min(hi, maxCols); i++ {
					hidden[i] = true
				}
			}
		}
	}
	page := Page{Title: title}
	n := 0
	for _, row := range data.all("x:row") {
		n++
		if ref := row.attr["r"]; ref != "" {
			n, _ = strconv.Atoi(ref)
		}
		if row.hidden() || zeroSize(row.attr["ht"]) {
			continue
		}
		col := 0
		for _, cell := range row.all("x:c") {
			col = nextColumn(cell.attr["r"], n, col)
			if col == 0 {
				return errOffice
			}
			if col > maxCols {
				o.Truncated = true
				continue
			}
			if hidden[col] {
				continue
			}
			value, err := cellValue(cell, shared)
			if err != nil {
				return err
			}
			value = o.take(value, maxCell)
			if strings.TrimSpace(value) == "" {
				continue
			}
			for len(page.Rows) < n {
				page.Rows = append(page.Rows, []string{})
			}
			for len(page.Rows[n-1]) < col {
				page.Rows[n-1] = append(page.Rows[n-1], "")
			}
			page.Rows[n-1][col-1] = value
		}
	}
	if len(page.Rows) != 0 {
		o.Pages = append(o.Pages, page)
	}
	return nil
}

func zeroSize(s string) bool {
	if s == "" {
		return false
	}
	v, err := strconv.ParseFloat(s, 64)
	return err != nil || !(v > 0)
}

func nextColumn(ref string, row, previous int) int {
	if ref == "" && previous < 16384 {
		return previous + 1
	}
	col, i := 0, 0
	for i < len(ref) && ref[i] >= 'A' && ref[i] <= 'Z' {
		col = 26*col + int(ref[i]-'A') + 1
		if col > 16384 {
			return 0
		}
		i++
	}
	if col <= previous || ref[i:] != strconv.Itoa(row) {
		return 0
	}
	return col
}

// A formula's source is never read or evaluated. Only an existing cached
// value, if present, can contribute to the preview.
func cellValue(cell *element, shared []string) (string, error) {
	if len(cell.all("x:v"))+len(cell.all("x:is")) > 1 {
		return "", errOffice
	}
	if cell.attr["t"] == "inlineStr" {
		if is := cell.one("x:is"); is != nil {
			return richText(is), nil
		}
		return "", nil
	}
	v := cell.one("x:v")
	if v == nil || v.text == "" {
		return "", nil
	}
	s := v.text
	switch cell.attr["t"] {
	case "s":
		i, err := strconv.Atoi(s)
		if err == nil && i >= 0 && i < len(shared) {
			return shared[i], nil
		}
	case "", "n":
		n, err := strconv.ParseFloat(s, 64)
		if err == nil && !math.IsInf(n, 0) && !math.IsNaN(n) {
			return s, nil
		}
	case "b":
		if s == "0" {
			return "FALSE", nil
		}
		if s == "1" {
			return "TRUE", nil
		}
	case "str", "e", "d":
		return s, nil
	}
	return "", errOffice
}
