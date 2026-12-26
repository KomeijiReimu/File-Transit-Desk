package filepreview

import (
	"archive/zip"
	"bytes"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

const (
	wordNS  = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`
	sheetNS = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"`
	slideNS = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"`
	refNS   = `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`
)

func officeZIP(t *testing.T, parts map[string]string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for name, data := range parts {
		f, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write([]byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func relationships(items string) string {
	return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` + items + `</Relationships>`
}

func rel(id, kind, target string) string {
	return fmt.Sprintf(`<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/%s" Target="%s"/>`, id, kind, target)
}

func partsFor(main, kind, body string) map[string]string {
	return map[string]string{
		"[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/` + main + `" ContentType="application/vnd.openxmlformats-officedocument.` + kind + `.main+xml"/></Types>`,
		"_rels/.rels":         relationships(rel("rId1", "officeDocument", main)),
		main:                  body,
	}
}

func wordParts(body string) map[string]string {
	return partsFor("word/document.xml", "wordprocessingml.document", `<w:document `+wordNS+`><w:body>`+body+`</w:body></w:document>`)
}

func TestWordBodyOnly(t *testing.T) {
	parts := wordParts(`<w:p><w:r><w:t>甲</w:t><w:tab/><w:t>乙</w:t></w:r>
		<w:del><w:r><w:t>deleted</w:t></w:r></w:del><w:moveFrom><w:r><w:t>old</w:t></w:r></w:moveFrom>
		<w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r>
		<w:r><w:instrText>instruction</w:instrText><t xmlns="urn:other">foreign</t></w:r>
		<w:ins><w:r><w:br/><w:t>&lt;b&gt;&amp;</w:t></w:r></w:ins></w:p>
		<w:tbl><w:tr><w:trPr><w:del/></w:trPr><w:tc><w:p><w:r><w:t>old row</w:t></w:r></w:p></w:tc></w:tr>
		<w:tr><w:tc><w:p><w:r><w:t>表格</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)
	parts["word/comments.xml"] = `<w:comments ` + wordNS + `><w:r><w:t>comment</w:t></w:r></w:comments>`
	doc, err := ReadOffice(officeZIP(t, parts), ".docx")
	if err != nil || doc.Truncated || len(doc.Pages) != 1 || doc.Pages[0].Text != "甲\t乙\n<b>&\n表格" {
		t.Fatalf("body: %+v, %v", doc, err)
	}
}

func TestWordHiddenPropertiesCanBeDisabled(t *testing.T) {
	parts := wordParts(`<w:p>
		<w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t>A</w:t></w:r>
		<w:r><w:rPr><w:webHidden w:val="0"/></w:rPr><w:t>B</w:t></w:r>
		<w:r><w:rPr><w:specVanish w:val="off"/></w:rPr><w:t>C</w:t></w:r>
		<w:r><w:rPr><w:vanish w:val="0"/><w:webHidden/></w:rPr><w:t>hidden</w:t></w:r></w:p>
		<w:tbl><w:tr><w:trPr><w:hidden w:val="false"/></w:trPr><w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr>
		<w:tr><w:trPr><w:hidden/></w:trPr><w:tc><w:p><w:r><w:t>hidden</w:t></w:r></w:p></w:tc></w:tr>
		<w:tr><w:trPr><w:del w:val="0"/></w:trPr><w:tc><w:p><w:r><w:t>deleted</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)
	doc, err := ReadOffice(officeZIP(t, parts), ".docx")
	if err != nil || len(doc.Pages) != 1 || doc.Pages[0].Text != "ABC\nD" {
		t.Fatalf("Word visibility: %+v, %v", doc, err)
	}
}

func bookParts(rows string) map[string]string {
	parts := partsFor("xl/workbook.xml", "spreadsheetml.sheet", `<workbook `+sheetNS+` `+refNS+`><sheets>
		<sheet name="Private" state="veryHidden" r:id="hidden"/><sheet name="数据" r:id="shown"/></sheets></workbook>`)
	parts["xl/_rels/workbook.xml.rels"] = relationships(rel("shown", "worksheet", "/xl/worksheets/sheet2.xml") +
		rel("hidden", "worksheet", "worksheets/sheet1.xml") + rel("strings", "sharedStrings", "sharedStrings.xml"))
	parts["xl/sharedStrings.xml"] = `<sst ` + sheetNS + `><si><t>unused</t></si><si><r><t>共</t></r><r><t>享</t></r><rPh><t>phonetic</t></rPh></si></sst>`
	parts["xl/worksheets/sheet1.xml"] = `<worksheet ` + sheetNS + `><sheetData><row><c><v>999</v></c></row></sheetData></worksheet>`
	parts["xl/worksheets/sheet2.xml"] = `<worksheet ` + sheetNS + `><cols><col min="2" max="3" hidden="true"/></cols><sheetData>` + rows + `</sheetData></worksheet>`
	return parts
}

func TestWorksheetCoordinatesAndVisibility(t *testing.T) {
	parts := bookParts(`<row r="1" hidden="1"><c r="A1"><v>1234</v></c></row>
		<row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3"><v>999</v></c><c r="C3"><v>999</v></c>
		<c r="D3" t="inlineStr"><is><t>文字</t></is></c><c r="F3"><v>3.14</v></c>
		<c r="G3"><f>1+2</f><v>3</v></c><c r="H3"><f>NOW()</f></c></row>
		<row r="4" ht="0"><c><v>999</v></c></row><row r="5"><c r="AA5" t="b"><v>1</v></c></row>`)
	doc, err := ReadOffice(officeZIP(t, parts), ".xlsx")
	want := [][]string{{}, {}, {"共享", "", "", "文字", "", "3.14", "3"}, {}, make([]string, 27)}
	want[4][26] = "TRUE"
	if err != nil || doc.Truncated || len(doc.Pages) != 1 || doc.Pages[0].Title != "数据" || !reflect.DeepEqual(doc.Pages[0].Rows, want) {
		t.Fatalf("sheet: %+v, %v", doc, err)
	}
}

func TestLargeSharedStringTable(t *testing.T) {
	parts := bookParts(`<row><c t="s"><v>99999</v></c><c r="D1" t="s"><v>0</v></c></row>`)
	var sst strings.Builder
	sst.WriteString(`<sst ` + sheetNS + ` count="100000" uniqueCount="100000">`)
	for i := 0; i < 100000; i++ {
		fmt.Fprintf(&sst, `<si><t>item%d</t></si>`, i)
	}
	sst.WriteString(`</sst>`)
	parts["xl/sharedStrings.xml"] = sst.String()
	doc, err := ReadOffice(officeZIP(t, parts), ".xlsx")
	want := [][]string{{"item99999", "", "", "item0"}}
	if err != nil || doc.Truncated || len(doc.Pages) != 1 || !reflect.DeepEqual(doc.Pages[0].Rows, want) {
		t.Fatalf("large shared string table: %+v, %v", doc, err)
	}
}

func TestSharedStringPathsAndIndexes(t *testing.T) {
	parts := bookParts(`<row><c t="s"><v>0</v></c><c r="D1" t="s"><v>1</v></c><c r="E1" t="s"><v>2</v></c></row>`)
	parts["xl/sharedStrings.xml"] = "\xef\xbb\xbf\r\n" + `<q:sst xmlns:q="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:m="urn:other">
		<m:si><q:t>foreign item</q:t></m:si><q:si/>
		<q:si><q:t xml:space="preserve"> A&amp;<![CDATA[B]]> </q:t><m:t>foreign text</m:t></q:si>
		<q:si><q:r><q:rPr><q:t>metadata</q:t></q:rPr><q:t>共</q:t></q:r><q:r><q:t>享</q:t></q:r>
		<q:rPh><q:t>phonetic</q:t></q:rPh><m:r><q:t>foreign run</q:t></m:r></q:si>
		<q:extLst><q:si><q:t>extension</q:t></q:si></q:extLst></q:sst>`
	doc, err := ReadOffice(officeZIP(t, parts), ".xlsx")
	want := [][]string{{"", "", "", " A&B ", "共享"}}
	if err != nil || doc.Truncated || len(doc.Pages) != 1 || !reflect.DeepEqual(doc.Pages[0].Rows, want) {
		t.Fatalf("shared string paths: %+v, %v", doc, err)
	}
}

func TestRejectInvalidSharedStrings(t *testing.T) {
	const name = "xl/sharedStrings.xml"
	parts := bookParts(`<row><c t="s"><v>0</v></c></row>`)
	start := `<sst ` + sheetNS + `><si><t>ok</t></si>`
	for _, bad := range []string{
		start, start + `</sst><sst/>`, start + `<!DOCTYPE extra></sst>`,
		"\r\n\ufeff" + start + `</sst>`, "\ufeff\ufeff" + start + `</sst>`, start + "</sst>\ufeff",
		start + strings.Repeat(`<ext>`, maxDepth) + strings.Repeat(`</ext>`, maxDepth) + `</sst>`,
		`<sst xmlns="urn:other"><si><t>foreign</t></si></sst>`,
		start + `<si><t><t>nested</t></t></si></sst>`,
	} {
		parts[name] = bad
		if _, err := ReadOffice(officeZIP(t, parts), ".xlsx"); err == nil {
			t.Fatalf("accepted malformed shared strings: %s", bad)
		}
	}
	data := officeZIP(t, map[string]string{name: start + `</sst>`})
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	z.File[0].CRC32 ^= 1
	o := office{parts: map[string]*zip.File{name: z.File[0]}}
	if _, err := o.sharedStrings(name); err == nil {
		t.Fatal("accepted shared strings with invalid CRC")
	}
}

func TestWorkbookWithChartsheet(t *testing.T) {
	const links = "xl/_rels/workbook.xml.rels"
	const target = "chartsheets/sheet3.xml"
	for _, state := range []string{"visible", "hidden", "veryHidden"} {
		parts := bookParts(`<row><c><v>42</v></c></row>`)
		parts["xl/workbook.xml"] = strings.Replace(parts["xl/workbook.xml"], "<sheets>", `<sheets><sheet name="Chart" state="`+state+`" r:id="chart"/>`, 1)
		parts[links] = strings.Replace(parts[links], "</Relationships>", rel("chart", "chartsheet", target)+"</Relationships>", 1)
		parts["xl/"+target] = `<chartsheet ` + sheetNS + `><drawing/></chartsheet>`
		doc, err := ReadOffice(officeZIP(t, parts), ".xlsx")
		if err != nil || doc.Truncated != (state == "visible") || len(doc.Pages) != 1 || doc.Pages[0].Title != "数据" || !reflect.DeepEqual(doc.Pages[0].Rows, [][]string{{"42"}}) {
			t.Fatalf("%s chartsheet: %+v, %v", state, doc, err)
		}
		original := parts[links]
		for _, bad := range []string{`TargetMode="External" Target="` + target + `"`, `Target="worksheets/sheet1.xml"`, `Target="chartsheets/missing.xml"`} {
			parts[links] = strings.Replace(original, `Target="`+target+`"`, bad, 1)
			if _, err := ReadOffice(officeZIP(t, parts), ".xlsx"); err == nil {
				t.Fatalf("accepted %s chartsheet with %s", state, bad)
			}
		}
	}
}

func TestWorksheetStopsBuildingRowsAtLimit(t *testing.T) {
	// The complete tree would exceed maxNodes even without attributes.
	row := `<row><c><v>7</v></c>` + strings.Repeat(`<c><v>8</v></c>`, 19) + `</row>`
	parts := bookParts(strings.Repeat(row, 6000))
	doc, err := ReadOffice(officeZIP(t, parts), ".xlsx")
	if err != nil || !doc.Truncated || len(doc.Pages) != 1 || len(doc.Pages[0].Rows) != maxRows {
		t.Fatalf("large worksheet: %d pages, truncated=%v, err=%v", len(doc.Pages), doc.Truncated, err)
	}
	last := doc.Pages[0].Rows[maxRows-1]
	if len(last) != 20 || !reflect.DeepEqual(last[:4], []string{"7", "", "", "8"}) {
		t.Fatalf("last row: %v", last)
	}
	const prefix = `<row r="200"><c r="A200"><v>1</v></c></row>`
	doc, err = ReadOffice(officeZIP(t, bookParts(prefix)), ".xlsx")
	if err != nil || doc.Truncated || len(doc.Pages[0].Rows) != maxRows {
		t.Fatalf("exact row limit: truncated=%v, err=%v", doc.Truncated, err)
	}
	for _, tail := range []string{
		`<row><c></row>`, `<row/><row r="199"/>`, `<row><row/></row>`, `<row><c r="A42"/></row>`,
		`<row/></sheetData><cols><col min="1" max="1" hidden="1"/></cols><sheetData>`,
	} {
		if _, err := ReadOffice(officeZIP(t, bookParts(prefix+tail)), ".xlsx"); err == nil {
			t.Fatalf("accepted malformed worksheet tail: %s", tail)
		}
	}
}

func slideParts(n int) map[string]string {
	parts := partsFor("ppt/presentation.xml", "presentationml.presentation", "")
	var refs, links strings.Builder
	for i := n; i > 0; i-- {
		id, target := fmt.Sprintf("r%d", i), fmt.Sprintf("slides/slide%d.xml", i)
		fmt.Fprintf(&refs, `<p:sldId id="%d" r:id="%s"/>`, 255+i, id)
		links.WriteString(rel(id, "slide", target))
		parts["ppt/"+target] = `<p:sld ` + slideNS + `><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>` + id + `</a:t></a:r></a:p></p:txBody></p:sp>
			<p:sp><p:nvSpPr><p:cNvPr hidden="true"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>hidden</a:t></a:r></a:p></p:txBody></p:sp>
			</p:spTree></p:cSld><p:extLst><a:t>metadata</a:t></p:extLst></p:sld>`
	}
	parts["ppt/presentation.xml"] = `<p:presentation ` + slideNS + ` ` + refNS + `><p:sldIdLst>` + refs.String() + `</p:sldIdLst></p:presentation>`
	parts["ppt/_rels/presentation.xml.rels"] = relationships(links.String())
	return parts
}

func TestSlideOrderAndVisibility(t *testing.T) {
	parts := slideParts(3)
	parts["ppt/slides/slide2.xml"] = strings.Replace(parts["ppt/slides/slide2.xml"], "<p:sld ", `<p:sld show="0" `, 1)
	parts["ppt/notesSlides/notesSlide1.xml"] = parts["ppt/slides/slide2.xml"]
	doc, err := ReadOffice(officeZIP(t, parts), ".pptx")
	if err != nil || doc.Truncated || len(doc.Pages) != 2 || doc.Pages[0].Text != "r3" || doc.Pages[1].Text != "r1" {
		t.Fatalf("slides: %+v, %v", doc, err)
	}
}

func TestSlideTableText(t *testing.T) {
	const frame = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr hidden="0"/></p:nvGraphicFramePr>
		<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>
		<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Apple</a:t></a:r><a:r><a:t>s</a:t></a:r></a:p></a:txBody></a:tc>
		<a:tc><a:txBody><a:p><a:fld><a:t>12</a:t></a:fld></a:p></a:txBody></a:tc></a:tr>
		<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Oranges</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
		<a:extLst><a:txBody><a:p><a:r><a:t>metadata</a:t></a:r></a:p></a:txBody></a:extLst>
		</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
	parts := slideParts(1)
	hidden := strings.Replace(frame, `hidden="0"`, `hidden="1"`, 1)
	parts["ppt/slides/slide1.xml"] = strings.Replace(parts["ppt/slides/slide1.xml"], "</p:spTree>", frame+hidden+"</p:spTree>", 1)
	parts["ppt/notesSlides/notesSlide1.xml"] = parts["ppt/slides/slide1.xml"]
	doc, err := ReadOffice(officeZIP(t, parts), ".pptx")
	if err != nil || len(doc.Pages) != 1 || doc.Pages[0].Text != "r1\nApples\n12\nOranges" {
		t.Fatalf("table: %+v, %v", doc, err)
	}
}

func TestOfficeTruncation(t *testing.T) {
	parts := wordParts(`<w:p><w:r><w:t>` + strings.Repeat("中", maxOutput/3+1) + `</w:t></w:r></w:p>`)
	doc, err := ReadOffice(officeZIP(t, parts), ".docx")
	if err != nil || !doc.Truncated || len(doc.Pages[0].Text) != maxOutput/3*3 || !utf8.ValidString(doc.Pages[0].Text) {
		t.Fatalf("Word truncation: %v", err)
	}
	parts = bookParts(`<row><c t="inlineStr"><is><t>` + strings.Repeat("a", maxCell+1) + `</t></is></c><c r="AG1"><v>2</v></c></row><row r="201"><c><v>3</v></c></row>`)
	doc, err = ReadOffice(officeZIP(t, parts), ".xlsx")
	if err != nil || !doc.Truncated || len(doc.Pages[0].Rows) != 1 || len(doc.Pages[0].Rows[0]) != 1 || len(doc.Pages[0].Rows[0][0]) != maxCell {
		t.Fatalf("sheet truncation: %v", err)
	}
	doc, err = ReadOffice(officeZIP(t, slideParts(maxPages+1)), ".pptx")
	if err != nil || !doc.Truncated || len(doc.Pages) != maxPages {
		t.Fatalf("slide truncation: %v", err)
	}
}

func TestRejectInvalidOffice(t *testing.T) {
	const para = `<w:p><w:r><w:t>visible</w:t></w:r></w:p>`
	reject := func(name, ext string, data []byte) {
		t.Helper()
		if doc, err := ReadOffice(data, ext); err == nil || len(doc.Pages) != 0 {
			t.Errorf("%s: expected rejection", name)
		}
	}
	good := officeZIP(t, wordParts(para))
	reject("extension", ".doc", good)
	reject("type mismatch", ".xlsx", good)
	reject("input limit", ".docx", append(good, make([]byte, maxInput)...))
	reject("broken ZIP", ".docx", good[:len(good)/2])
	reject("only deletions", ".docx", officeZIP(t, wordParts("<w:del>"+para+"</w:del>")))
	reject("bad XML", ".docx", officeZIP(t, wordParts(para+"<w:p>")))
	reject("depth", ".docx", officeZIP(t, wordParts(para+strings.Repeat("<w:ins>", maxDepth)+strings.Repeat("</w:ins>", maxDepth))))
	for _, ref := range []string{`<c r="A2"><v>1</v></c>`, `<c t="s"><v>99</v></c>`, `<c r="A1"><v>1</v></c><c r="A1"><v>2</v></c>`} {
		reject("bad cell", ".xlsx", officeZIP(t, bookParts("<row>"+ref+"</row>")))
	}
	for _, target := range []string{"../slides/slide1.xml", "https://example.org/slide.xml", "notesSlides/notesSlide1.xml"} {
		parts := slideParts(1)
		parts["ppt/_rels/presentation.xml.rels"] = relationships(rel("r1", "slide", target))
		reject("invalid target", ".pptx", officeZIP(t, parts))
	}
	parts := wordParts(para)
	parts["WORD/document.xml"] = parts["word/document.xml"]
	reject("ambiguous part", ".docx", officeZIP(t, parts))
	parts = wordParts(para)
	parts["_rels/.rels"] = relationships(rel("id", "officeDocument", "word/document.xml") + rel("id", "officeDocument", "word/document.xml"))
	reject("duplicate ID", ".docx", officeZIP(t, parts))
	parts = wordParts(para)
	parts["unused"] = strings.Repeat("x", maxPart+1)
	reject("oversized part", ".docx", officeZIP(t, parts))
	for i := 0; i < maxExpanded/maxPart; i++ {
		parts[fmt.Sprint(i)] = parts["unused"][:maxPart]
	}
	delete(parts, "unused")
	reject("expansion limit", ".docx", officeZIP(t, parts))
	parts = wordParts(para)
	for i := 0; i < maxEntries; i++ {
		parts[fmt.Sprint(i)] = ""
	}
	reject("entry count", ".docx", officeZIP(t, parts))
}
