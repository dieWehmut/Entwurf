use entwurf_core::{
    ingest::{ingest_path, ingest_paths, Diagnostic, DiagnosticLevel, IngestOptions},
    workspace::Workspace,
};
use std::fmt::Write;

// Public, synthetic PDF. The visible crop is entirely outside a zero-origin
// rectangle of the same size. The latter contains only the hidden text.
fn cropped_pdf(pages: &[(u16, &str)]) -> String {
    let kids = (0..pages.len())
        .map(|i| format!("{} 0 R", 4 + 2 * i))
        .collect::<Vec<_>>()
        .join(" ");
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".into(),
        format!("<< /Type /Pages /Count {} /Kids [{kids}] >>", pages.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into(),
    ];
    for (rotation, text) in pages {
        let content = objects.len() + 2;
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 720 600] /CropBox [400 400 650 560] \
             /Rotate {rotation} /Resources << /Font << /F1 3 0 R >> >> /Contents {content} 0 R >>"
        ));
        let stream = format!(
            "BT /F1 12 Tf 20 30 Td (HIDDEN) Tj ET\nBT /F1 12 Tf 430 460 Td ({text}) Tj ET\n"
        );
        objects.push(format!(
            "<< /Length {} >>\nstream\n{stream}endstream",
            stream.len()
        ));
    }
    let count = objects.len() + 1;
    let mut pdf = "%PDF-1.4\n".to_owned();
    let mut xref = format!("xref\n0 {count}\n0000000000 65535 f \n");
    for (i, object) in objects.iter().enumerate() {
        writeln!(xref, "{:010} 00000 n ", pdf.len()).unwrap();
        writeln!(pdf, "{} 0 obj\n{object}\nendobj", i + 1).unwrap();
    }
    let offset = pdf.len();
    writeln!(
        pdf,
        "{xref}trailer\n<< /Size {count} /Root 1 0 R >>\nstartxref\n{offset}\n%%EOF"
    )
    .unwrap();
    pdf
}

#[test]
#[ignore = "requires pinned PDFium: ENTWURF_PDFIUM_DIR"]
fn shifted_crop_uses_visible_coordinates_at_every_rotation() {
    let dir = tempfile::tempdir().unwrap();
    let pdf = dir.path().join("shifted.pdf");
    let pages = [(0, "ZERO"), (90, "NINETY"), (180, "HALF"), (270, "THREE")];
    std::fs::write(&pdf, cropped_pdf(&pages)).unwrap();
    let result = ingest_path(&pdf, &IngestOptions::standard()).unwrap();
    assert!(result.diagnostics.is_empty(), "{:?}", result.diagnostics);
    assert_eq!(result.nodes.len(), pages.len());
    for (i, node) in result.nodes.iter().enumerate() {
        assert_eq!(node.body.trim(), pages[i].1);
        assert_eq!(node.anchors[0].page, Some(i as u32 + 1));
    }
    assert!(result
        .source
        .notes
        .iter()
        .all(|note| !note.contains("HIDDEN")));
}

fn local_ocr() -> IngestOptions {
    IngestOptions {
        binary_dir: std::env::var_os("ENTWURF_TEST_OCR_DIR").map(Into::into),
        ..IngestOptions::standard()
    }
}

fn empty_page_notes(notes: &[String]) -> Vec<Diagnostic> {
    notes
        .iter()
        .filter_map(|note| note.strip_prefix("ingestion_diagnostic:"))
        .map(|json| serde_json::from_str::<Diagnostic>(json).unwrap())
        .filter(|d| d.code == "pdf_page_text_empty")
        .collect()
}

#[test]
#[ignore = "requires pinned PDFium and Tesseract chi_sim+eng"]
fn empty_visible_pages_keep_one_based_ranges_and_never_import_hidden_text() {
    let dir = tempfile::tempdir().unwrap();
    let pdf = dir.path().join("blank-regions.pdf");
    let pages = [(0, ""), (90, ""), (180, "VISIBLE"), (270, ""), (0, "LAST")];
    std::fs::write(&pdf, cropped_pdf(&pages)).unwrap();
    let report = ingest_paths(&[pdf], &local_ocr()).unwrap();
    assert_eq!(report.diagnostics.len(), 1, "{:?}", report.diagnostics);
    let ir = report.into_ir("p", "t", "Lesson");
    let notes = empty_page_notes(&ir.sources[0].notes);
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].level, DiagnosticLevel::Info);
    assert_eq!(
        notes[0].message,
        "第 1-2、4 页未提取到文字，可能是图示或空白页，请对照原页确认。"
    );
    assert!(ir.unverified.is_empty());
    assert_eq!(ir.nodes.len(), 2);
    assert_eq!(ir.nodes[0].anchors[0].page, Some(3));
    assert_eq!(ir.nodes[1].anchors[0].page, Some(5));
    assert!(ir.sources[0]
        .notes
        .iter()
        .all(|note| !note.contains("HIDDEN")));
}

#[test]
#[ignore = "requires pinned PDFium and Tesseract chi_sim+eng"]
fn empty_page_note_stays_with_its_pdf_after_a_multi_file_import_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let first = dir.path().join("first.pdf");
    let second = dir.path().join("second.pdf");
    std::fs::write(&first, cropped_pdf(&[(0, "FIRST")])).unwrap();
    std::fs::write(&second, cropped_pdf(&[(90, "SECOND"), (180, "")])).unwrap();
    let root = dir.path().join("project");
    let mut ws = Workspace::create(&root, "Lesson").unwrap();
    let task = ws
        .create_task("Import", None)
        .unwrap()
        .selected_task_id
        .unwrap();
    ws.import_sources(&task, &[first, second], &local_ocr())
        .unwrap();
    drop(ws);
    let ws = Workspace::open(root).unwrap();
    let ir = ws.project().current_ir(&task).unwrap();
    assert_eq!(ir.sources.len(), 2);
    assert!(empty_page_notes(&ir.sources[0].notes).is_empty());
    let notes = empty_page_notes(&ir.sources[1].notes);
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].level, DiagnosticLevel::Info);
    assert!(notes[0].message.starts_with("第 2 页"));
    assert!(ir.unverified.is_empty());
}
