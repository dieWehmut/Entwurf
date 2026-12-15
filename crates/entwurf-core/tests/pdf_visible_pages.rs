use entwurf_core::ingest::{ingest_path, IngestOptions};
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
