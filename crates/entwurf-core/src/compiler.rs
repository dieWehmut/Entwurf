//! Deterministic artifact compilation. SVG is the authoritative vector page;
//! PNG rasterizes the authoritative SVG; PDF and SVG export one Typst scene.

use crate::files as fs;
use std::path::{Path, PathBuf};

use resvg::tiny_skia;
use resvg::usvg;
use serde::{Deserialize, Serialize};

use crate::error::{EntwurfError, Result};
use crate::ir::{KnowledgeIr, StyleSpec};
use crate::layout::LayoutOptions;
use crate::model::{mm_to_pt, LayoutDocument};
use crate::validate::{validate_ir, validate_layout, ValidationOptions};

#[derive(Debug, Clone)]
pub struct CompileOptions {
    pub output_dir: PathBuf,
    pub raster_dpi: f32,
    pub layout: LayoutOptions,
    pub validation: ValidationOptions,
    pub write_manifest: bool,
    pub auto_repair: bool,
    pub repair_rounds_used: u16,
    pub visual_plan: Option<crate::ir::VisualPlan>,
}

impl CompileOptions {
    pub fn new(output_dir: impl Into<PathBuf>) -> Self {
        Self {
            output_dir: output_dir.into(),
            raster_dpi: 300.0,
            layout: LayoutOptions::default(),
            validation: ValidationOptions::default(),
            write_manifest: true,
            auto_repair: true,
            repair_rounds_used: 0,
            visual_plan: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactSet {
    pub svg_paths: Vec<PathBuf>,
    pub png_paths: Vec<PathBuf>,
    pub pdf_path: PathBuf,
    pub manifest_path: Option<PathBuf>,
    pub ir_path: PathBuf,
    pub page_count: u16,
    pub validation_passed: bool,
    pub validation_report: crate::ir::ValidationReport,
    pub layout_document: LayoutDocument,
    pub effective_layout: LayoutOptions,
    pub visual_repairs: Vec<crate::model::VisualRepairRecord>,
    pub visual_plan_warnings: Vec<crate::project::ImportWarning>,
    pub visual_plan_status: Option<crate::project::VisualPlanStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactManifest {
    pub schema_version: u32,
    pub project_id: String,
    pub task_id: String,
    pub ir_id: String,
    pub ir_hash: String,
    pub generated_at: chrono::DateTime<chrono::Utc>,
    pub page_count: u16,
    pub width_mm: f32,
    pub height_mm: f32,
    pub files: Vec<ManifestFile>,
    pub block_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestFile {
    pub role: String,
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone)]
pub struct PreparedCompilation {
    pub document: Option<LayoutDocument>,
    pub validation: crate::ir::ValidationReport,
    pub svg_pages: Vec<String>,
    pub effective_layout: LayoutOptions,
    pub visual_repairs: Vec<crate::model::VisualRepairRecord>,
    pub visual_plan_warnings: Vec<crate::project::ImportWarning>,
    pub visual_plan_status: Option<crate::project::VisualPlanStatus>,
    scene: Option<typst_layout::PagedDocument>,
}

/// Produce the exact export scene for desktop previews. Preserve blocking
/// diagnostics instead of losing them in a generic export exception.
pub fn prepare(
    ir: &KnowledgeIr,
    style: &StyleSpec,
    options: &CompileOptions,
) -> Result<PreparedCompilation> {
    let mut result = prepare_once(ir, style, options)?;
    let mut records = Vec::new();
    if options.auto_repair {
        for round in options.repair_rounds_used.saturating_add(1)..=3 {
            if !crate::visual_repair::repairable(&result.validation) {
                break;
            }
            let before = result.effective_layout.clone();
            let (after, reason) =
                crate::visual_repair::next_options(&before, round, &result.validation);
            if before == after {
                break;
            }
            let before_hash = crate::visual_repair::geometry_hash(result.document.as_ref());
            let mut trial = options.clone();
            trial.layout = after;
            trial.auto_repair = false;
            let next = prepare_once(ir, style, &trial)?;
            records.push(crate::visual_repair::record(
                ir,
                style,
                round,
                reason,
                before,
                next.effective_layout.clone(),
                before_hash,
                crate::visual_repair::geometry_hash(next.document.as_ref()),
                next.validation.is_passing(),
            ));
            result = next;
        }
    }
    result.visual_repairs = records;
    Ok(result)
}

fn prepare_once(
    ir: &KnowledgeIr,
    style: &StyleSpec,
    options: &CompileOptions,
) -> Result<PreparedCompilation> {
    let mut validation = validate_ir(ir, &options.validation)?;
    crate::validate::validate_style(style, &mut validation, &options.validation);
    let mut prepared = PreparedCompilation {
        document: None,
        validation,
        svg_pages: Vec::new(),
        effective_layout: options.layout.clone(),
        visual_repairs: Vec::new(),
        visual_plan_warnings: Vec::new(),
        visual_plan_status: options
            .visual_plan
            .as_ref()
            .map(|_| crate::project::VisualPlanStatus::NotEvaluated),
        scene: None,
    };
    if !prepared.validation.is_passing() {
        return Ok(prepared);
    }
    let layout_options = LayoutOptions {
        max_pages: options
            .layout
            .max_pages
            .min(options.validation.max_pages)
            .min(style.paper.max_pages),
        ..options.layout.clone()
    };
    prepared.effective_layout = layout_options.clone();
    let planned =
        crate::visual_plan::layout(ir, style, &layout_options, options.visual_plan.as_ref());
    prepared.visual_plan_warnings = planned.warnings;
    prepared.visual_plan_status = planned.status;
    for warning in &prepared.visual_plan_warnings {
        prepared.validation.push(
            &warning.code,
            crate::ir::Severity::Warning,
            &warning.message,
        );
    }
    let document = match planned.document {
        Ok(document) => document,
        Err(error) => {
            prepared.validation.push(
                "compile_layout",
                crate::ir::Severity::Blocking,
                error.to_string(),
            );
            return Ok(prepared);
        }
    };
    validate_layout(ir, &document, &mut prepared.validation, &options.validation)?;
    if !prepared.validation.is_passing() {
        prepared.document = Some(document);
        return Ok(prepared);
    }
    let scene = match crate::scene::scene(&document, ir, style, &layout_options) {
        Ok(scene) => scene,
        Err(error) => {
            prepared.validation.push(
                "compile_render",
                crate::ir::Severity::Blocking,
                error.to_string(),
            );
            prepared.document = Some(document);
            return Ok(prepared);
        }
    };
    prepared.svg_pages = scene
        .pages()
        .iter()
        .map(|page| annotate_svg(typst_svg::svg(page, &Default::default()), &ir.title))
        .collect();
    prepared.document = Some(document);
    prepared.scene = Some(scene);
    Ok(prepared)
}

/// Export artifacts rendered and serialized in memory. Nothing is written to
/// the output directory until `publish` is called.
#[derive(Debug)]
pub struct RenderedExport {
    output_dir: PathBuf,
    write_manifest: bool,
    data: Vec<(String, String, Vec<u8>)>,
    artifacts: ArtifactSet,
}

impl RenderedExport {
    pub fn artifacts(&self) -> &ArtifactSet {
        &self.artifacts
    }

    pub fn into_artifacts(self) -> ArtifactSet {
        self.artifacts
    }

    /// Publish the rendered files. A non-empty directory is only accepted when
    /// it is a previous Entwurf export (a valid project mirror or manifest);
    /// stale files are removed only when the previous manifest recorded them.
    pub fn publish(&self) -> Result<()> {
        publish_rendered(&self.output_dir, self.write_manifest, &self.data)
    }
}

/// Reject an output directory that already contains files not produced by
/// Entwurf. Existing Entwurf exports and projects remain valid targets so they
/// can be refreshed in place without touching unrelated files.
pub fn verify_output_directory(output_dir: &Path) -> Result<()> {
    inspect_output_directory(output_dir).map(|_| ())
}

pub fn render(
    ir: &KnowledgeIr,
    style: &StyleSpec,
    options: &CompileOptions,
) -> Result<RenderedExport> {
    if !options.raster_dpi.is_finite() || options.raster_dpi < 1.0 || options.raster_dpi > 600.0 {
        return Err(EntwurfError::Render(
            "raster DPI must be between 1 and 600".into(),
        ));
    }
    verify_output_directory(&options.output_dir)?;
    let prepared = prepare(ir, style, options)?;
    if !prepared.validation.is_passing() {
        return Err(EntwurfError::ValidationBlocked {
            blocking: prepared.validation.blocking_count(),
        });
    }
    let validation = prepared.validation;
    let document = prepared.document.expect("passing preparation has geometry");
    let scene = prepared.scene.expect("passing preparation has scene");
    let pdf = typst_pdf::pdf(
        &scene,
        &typst_pdf::PdfOptions {
            tagged: false,
            ..Default::default()
        },
    )
    .map_err(|error| EntwurfError::Render(format!("PDF export: {error:?}")))?;
    let mut data: Vec<(String, String, Vec<u8>)> = Vec::new();
    for (index, page) in scene.pages().iter().enumerate() {
        let svg = prepared.svg_pages[index].clone();
        let png = rasterize_svg(
            svg.as_bytes(),
            page.frame.width().to_pt(),
            page.frame.height().to_pt(),
            options.raster_dpi,
        )?;
        data.push((
            format!("svg:page-{}", index + 1),
            format!("page-{:02}.svg", index + 1),
            svg.into_bytes(),
        ));
        data.push((
            format!("png:page-{}", index + 1),
            format!("preview-{:02}.png", index + 1),
            png,
        ));
    }
    data.push(("pdf".into(), "entwurf.pdf".into(), pdf));
    let ir_json =
        serde_json::to_vec_pretty(ir).map_err(|error| EntwurfError::Export(error.to_string()))?;
    let ir_hash = crate::ingest::hash_bytes(&ir_json);
    data.push(("ir".into(), "knowledge.ir.json".into(), ir_json));
    data.push((
        "layout".into(),
        "layout.json".into(),
        serde_json::to_vec_pretty(&document).map_err(|e| EntwurfError::Export(e.to_string()))?,
    ));
    let files = data
        .iter()
        .map(|(role, path, bytes)| ManifestFile {
            role: role.clone(),
            path: path.clone(),
            bytes: bytes.len() as u64,
            sha256: crate::ingest::hash_bytes(bytes),
        })
        .collect();
    if options.write_manifest {
        let manifest = ArtifactManifest {
            schema_version: 1,
            project_id: ir.project_id.clone(),
            task_id: ir.task_id.clone(),
            ir_id: ir.id.clone(),
            ir_hash,
            generated_at: ir.updated_at,
            page_count: scene.pages().len() as u16,
            width_mm: style.paper.width_mm,
            height_mm: style.paper.height_mm,
            files,
            block_ids: document.all_nodes().map(|n| n.node_id.clone()).collect(),
        };
        data.push((
            "manifest".into(),
            "manifest.json".into(),
            serde_json::to_vec_pretty(&manifest)
                .map_err(|e| EntwurfError::Export(e.to_string()))?,
        ));
    }
    let artifacts = ArtifactSet {
        svg_paths: (1..=scene.pages().len())
            .map(|i| options.output_dir.join(format!("page-{i:02}.svg")))
            .collect(),
        png_paths: (1..=scene.pages().len())
            .map(|i| options.output_dir.join(format!("preview-{i:02}.png")))
            .collect(),
        pdf_path: options.output_dir.join("entwurf.pdf"),
        manifest_path: options
            .write_manifest
            .then(|| options.output_dir.join("manifest.json")),
        ir_path: options.output_dir.join("knowledge.ir.json"),
        page_count: scene.pages().len() as u16,
        validation_passed: true,
        validation_report: validation,
        layout_document: document,
        effective_layout: prepared.effective_layout,
        visual_repairs: prepared.visual_repairs,
        visual_plan_warnings: prepared.visual_plan_warnings,
        visual_plan_status: prepared.visual_plan_status,
    };
    Ok(RenderedExport {
        output_dir: options.output_dir.clone(),
        write_manifest: options.write_manifest,
        data,
        artifacts,
    })
}

pub fn compile(
    ir: &KnowledgeIr,
    style: &StyleSpec,
    options: &CompileOptions,
) -> Result<ArtifactSet> {
    let rendered = render(ir, style, options)?;
    rendered.publish()?;
    Ok(rendered.into_artifacts())
}

#[derive(Default)]
struct OutputInspection {
    recorded_files: Vec<String>,
    had_manifest: bool,
}

fn is_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_tool_output_name(name: &str) -> bool {
    let single_component = matches!(
        Path::new(name).components().collect::<Vec<_>>().as_slice(),
        [std::path::Component::Normal(_)]
    );
    if !single_component {
        return false;
    }
    if matches!(
        name,
        "manifest.json" | "entwurf.pdf" | "knowledge.ir.json" | "layout.json"
    ) {
        return true;
    }
    name.strip_prefix("page-")
        .and_then(|rest| rest.strip_suffix(".svg"))
        .is_some_and(is_digits)
        || name
            .strip_prefix("preview-")
            .and_then(|rest| rest.strip_suffix(".png"))
            .is_some_and(is_digits)
}

/// Accept only manifests with the exact shape this compiler writes. A random
/// user `manifest.json` must not make the directory look tool-owned.
fn owned_manifest_files(bytes: &[u8]) -> Option<Vec<String>> {
    let manifest: ArtifactManifest = serde_json::from_slice(bytes).ok()?;
    if manifest.schema_version != 1
        || manifest.project_id.is_empty()
        || manifest.task_id.is_empty()
        || manifest.ir_id.is_empty()
        || manifest.ir_hash.len() != 64
        || !manifest
            .ir_hash
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
        || manifest.files.is_empty()
    {
        return None;
    }
    let mut files = Vec::with_capacity(manifest.files.len());
    for file in &manifest.files {
        if !is_tool_output_name(&file.path) {
            return None;
        }
        files.push(file.path.clone());
    }
    Some(files)
}

fn inspect_output_directory(output_dir: &Path) -> Result<OutputInspection> {
    if !fs::exists(output_dir) {
        return Ok(OutputInspection::default());
    }
    let entries =
        fs::read_dir(output_dir).map_err(|error| EntwurfError::read(output_dir, error))?;
    let mut existing_tool_files = Vec::new();
    let mut empty = true;
    for entry in entries {
        let entry = entry.map_err(|error| EntwurfError::read(output_dir, error))?;
        empty = false;
        let is_file = entry.file_type().is_ok_and(|kind| kind.is_file());
        let name = entry.file_name();
        if let (true, Some(name)) = (is_file, name.to_str()) {
            if is_tool_output_name(name) {
                existing_tool_files.push(name.to_owned());
            }
        }
    }
    if empty {
        return Ok(OutputInspection::default());
    }
    let manifest_path = output_dir.join("manifest.json");
    let manifest_files = match fs::read(&manifest_path) {
        Ok(bytes) => owned_manifest_files(&bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(EntwurfError::read(&manifest_path, error)),
    };
    let had_manifest = manifest_files.is_some();
    let paths = crate::storage::ProjectPaths::new(output_dir);
    let has_project = matches!(
        crate::storage::read_project_mirror(&paths),
        Ok(Some(_))
    );
    if had_manifest || has_project {
        // A project mirror can accept a directory whose previous export has no
        // parseable manifest. In that case only strict tool-output names are
        // cleanup candidates; user files are never touched.
        let recorded_files = match manifest_files {
            Some(files) => files,
            None => existing_tool_files,
        };
        return Ok(OutputInspection {
            recorded_files,
            had_manifest,
        });
    }
    Err(EntwurfError::InvalidInput(format!(
        "output directory {} is not empty and was not created by Entwurf; refusing to overwrite or delete existing files (choose an empty --out directory)",
        output_dir.display()
    )))
}

// Finish every validation, shape, and raster operation before publishing any
// artifact. A failed formula, glyph, or project update never leaves a
// half-exported bundle.
fn publish_rendered(
    output_dir: &Path,
    write_manifest: bool,
    data: &[(String, String, Vec<u8>)],
) -> Result<()> {
    let inspection = inspect_output_directory(output_dir)?;
    fs::create_dir_all(output_dir).map_err(|e| EntwurfError::write(output_dir, e))?;
    for (_, name, bytes) in data {
        let path = output_dir.join(name);
        crate::storage::write_atomic(&path, bytes)?;
    }
    let mut cleanup = inspection.recorded_files;
    if !write_manifest && inspection.had_manifest {
        cleanup.push("manifest.json".into());
    }
    for name in cleanup {
        if !is_tool_output_name(&name)
            || data.iter().any(|(_, current, _)| current == &name)
        {
            continue;
        }
        let path = output_dir.join(&name);
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(EntwurfError::write(&path, error)),
        }
    }
    Ok(())
}

/// Outlined glyphs need an accessible document name for SVG readers.
fn annotate_svg(mut svg: String, title: &str) -> String {
    let title = title
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    svg = svg.replacen("<svg ", "<svg role=\"img\" ", 1);
    if let Some(index) = svg.find('>') {
        svg.insert_str(index + 1, &format!("<title>{title}</title>"));
    }
    svg
}

fn rasterize_svg(svg: &[u8], width_pt: f64, height_pt: f64, dpi: f32) -> Result<Vec<u8>> {
    let tree = usvg::Tree::from_data(svg, &usvg::Options::default())
        .map_err(|e| EntwurfError::Render(e.to_string()))?;
    // SVG's intrinsic dimensions may be CSS pixels. Derive physical output size
    // from the authoritative Typst page in points, not a guessed SVG unit.
    let width = (width_pt * f64::from(dpi) / 72.0).round() as u32;
    let height = (height_pt * f64::from(dpi) / 72.0).round() as u32;
    if u64::from(width) * u64::from(height) > 100_000_000 {
        return Err(EntwurfError::Render(
            "raster canvas exceeds 100 megapixels".into(),
        ));
    }
    let mut pixmap = tiny_skia::Pixmap::new(width, height)
        .ok_or_else(|| EntwurfError::Render("cannot allocate raster canvas".into()))?;
    let transform = tiny_skia::Transform::from_scale(
        width as f32 / tree.size().width(),
        height as f32 / tree.size().height(),
    );
    resvg::render(&tree, transform, &mut pixmap.as_mut());
    let rgba: Vec<u8> = pixmap
        .pixels()
        .iter()
        .flat_map(|p| {
            let c = p.demultiply();
            [c.red(), c.green(), c.blue(), c.alpha()]
        })
        .collect();
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let pixels_per_meter = (dpi / 0.0254).round() as u32;
        encoder.set_pixel_dims(Some(png::PixelDimensions {
            xppu: pixels_per_meter,
            yppu: pixels_per_meter,
            unit: png::Unit::Meter,
        }));
        let mut writer = encoder
            .write_header()
            .map_err(|e| EntwurfError::Export(e.to_string()))?;
        writer
            .write_image_data(&rgba)
            .map_err(|e| EntwurfError::Export(e.to_string()))?;
    }
    Ok(bytes)
}

pub fn render_svg(
    document: &LayoutDocument,
    ir: &KnowledgeIr,
    style: &StyleSpec,
    options: &LayoutOptions,
) -> Result<String> {
    let scene = crate::scene::scene(document, ir, style, options)?;
    Ok(typst_svg::svg_merged(
        &scene,
        &Default::default(),
        typst::layout::Abs::pt(12.0),
    ))
}
pub fn export_svg_bundle(
    document: &LayoutDocument,
    ir: &KnowledgeIr,
    style: &StyleSpec,
    options: &LayoutOptions,
    out: &Path,
) -> Result<()> {
    fs::write(out, render_svg(document, ir, style, options)?)
        .map_err(|e| EntwurfError::write(out, e))
}
pub fn a3_dimensions(style: &StyleSpec) -> (f32, f32) {
    (
        mm_to_pt(style.paper.width_mm),
        mm_to_pt(style.paper.height_mm),
    )
}
