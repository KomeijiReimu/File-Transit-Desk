"""Small deterministic OOXML samples for the derived-content browser check."""

from pathlib import Path
import sys
from zipfile import ZipFile, ZIP_DEFLATED


SCHEMA = 'http://schemas.openxmlformats.org/'
OFFICE = SCHEMA + 'officeDocument/2006/relationships'
MIME = 'application/vnd.openxmlformats-officedocument.'


def fixture(filename, main, kind, body, children=()):
    parts = {main: body}
    types = [f'<Override PartName="/{main}" ContentType="{MIME}{kind}.main+xml"/>']

    def relations(items):
        return (f'<Relationships xmlns="{SCHEMA}package/2006/relationships">'
                + ''.join(f'<Relationship Id="rId{i}" Type="{OFFICE}/{rel}" Target="{target}"/>'
                          for i, (rel, target) in enumerate(items, 1)) + '</Relationships>')

    parts['_rels/.rels'] = relations([('officeDocument', main)])
    if children:
        base, part = main.split('/')
        parts[f'{base}/_rels/{part}.rels'] = relations([(rel, path) for rel, path, _ in children])
        for rel, path, xml in children:
            parts[f'{base}/{path}'] = xml
            mime = MIME + kind.split('.')[0] + '.' + rel + '+xml'
            types.append(f'<Override PartName="/{base}/{path}" ContentType="{mime}"/>')
    parts['[Content_Types].xml'] = (
        f'<Types xmlns="{SCHEMA}package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>' + ''.join(types) + '</Types>')
    with ZipFile(Path(sys.argv[1]) / filename, 'x', ZIP_DEFLATED) as out:
        for name, xml in parts.items():
            out.writestr(name, xml)


if __name__ == '__main__':
    fixture('通知.docx', 'word/document.xml', 'wordprocessingml.document',
            f'<w:document xmlns:w="{SCHEMA}wordprocessingml/2006/main"><w:body>'
            '<w:p><w:r><w:t>集合地点：&lt;北门&gt; &amp; 展厅</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>请在九点前到达。</w:t></w:r></w:p></w:body></w:document>')

    sheet = SCHEMA + 'spreadsheetml/2006/main'
    fixture('用量.xlsx', 'xl/workbook.xml', 'spreadsheetml.sheet',
            f'<workbook xmlns="{sheet}" xmlns:r="{OFFICE}"><sheets>'
            '<sheet name="器材" sheetId="1" r:id="rId1"/></sheets></workbook>',
            [('worksheet', 'worksheets/sheet1.xml', f'<worksheet xmlns="{sheet}"><sheetData>'
              '<row r="1"><c r="A1" t="inlineStr"><is><t>三脚架</t></is></c><c r="B1"><v>12</v></c></row>'
              '<row r="201"><c r="A201"><v>45678</v></c></row></sheetData></worksheet>')])

    slides = SCHEMA + 'presentationml/2006/main'
    fixture('路线.pptx', 'ppt/presentation.xml', 'presentationml.presentation',
            f'<p:presentation xmlns:p="{slides}" xmlns:r="{OFFICE}"><p:sldIdLst>'
            '<p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
            [('slide', f'slides/slide{i}.xml', f'<p:sld xmlns:p="{slides}" xmlns:a="{SCHEMA}drawingml/2006/main">'
              f'<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody>'
              '</p:sp></p:spTree></p:cSld></p:sld>') for i, text in enumerate(['上午：海边', '下午：灯塔'], 1)])
