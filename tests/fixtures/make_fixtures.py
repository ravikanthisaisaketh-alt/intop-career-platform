"""Builds tiny but REAL resume files for the resume-analyzer tests.
Run once: python3 tests/fixtures/make_fixtures.py   (output is committed; no network, stdlib only)."""
import zipfile, pathlib

here = pathlib.Path(__file__).parent
lines = [
    "Jane Student - Resume",
    "Education: B.Tech Computer Science, 2026",
    "Experience: Built 3 projects used by 200 users with Python and React",
    "Projects: Career tracker app, improved response time by 40%",
    "Skills: Python, React, SQL, Machine Learning",
]

# ---- PDF (one page, one font, text objects), with a correct xref table ----
def pdf_escape(s): return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
stream = "BT /F1 12 Tf 50 750 Td 16 TL " + " ".join(f"({pdf_escape(l)}) Tj T*" for l in lines) + " ET"
objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
]
out = b"%PDF-1.4\n"; offsets = []
for i, o in enumerate(objs, 1):
    offsets.append(len(out)); out += f"{i} 0 obj\n{o}\nendobj\n".encode("latin-1")
xref = len(out)
out += f"xref\n0 {len(objs)+1}\n0000000000 65535 f \n".encode()
for off in offsets: out += f"{off:010d} 00000 n \n".encode()
out += f"trailer\n<< /Size {len(objs)+1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
(here / "resume.pdf").write_bytes(out)

# ---- DOCX (a zip with the minimal required parts) ----
def p(t): return f"<w:p><w:r><w:t xml:space=\"preserve\">{t}</w:t></w:r></w:p>"
doc = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
       '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
       + "".join(p(l) for l in lines) + "</w:body></w:document>")
with zipfile.ZipFile(here / "resume.docx", "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
    z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    z.writestr("word/document.xml", doc)
print("wrote resume.pdf and resume.docx")
