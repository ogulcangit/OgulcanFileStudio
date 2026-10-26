//! Quality measurement: SSIMULACRA2 for stills (on full-resolution tiles), VMAF for video.

use crate::ffmpeg::{self, Tools};
use anyhow::{Result, anyhow, bail};
use fast_ssim2::{PixelDescriptor, PixelSlice, Ssimulacra2Reference};
use rayon::prelude::*;
use std::path::Path;
use std::time::Duration;

/// Full-resolution regions the score is computed on. Aligned to 16 px so a tile
/// encoded on its own has the same JPEG block grid as the whole image.
#[derive(Clone, Copy, Debug)]
pub struct Tile {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
}

pub fn tiles(w: usize, h: usize) -> Vec<Tile> {
    const T: usize = 320;
    if w < T * 3 || h < T * 3 {
        return vec![Tile { x: 0, y: 0, w, h }];
    }
    let at = |fx: f64, fy: f64| {
        let x = (((w as f64 * fx) as usize).saturating_sub(T / 2) / 16 * 16).min(w - T);
        let y = (((h as f64 * fy) as usize).saturating_sub(T / 2) / 16 * 16).min(h - T);
        Tile { x, y, w: T, h: T }
    };
    vec![at(0.5, 0.5), at(0.2, 0.2), at(0.8, 0.2), at(0.2, 0.8), at(0.8, 0.8)]
}

pub fn crop(rgb: &[u8], w: usize, t: &Tile) -> Vec<u8> {
    let mut out = Vec::with_capacity(t.w * t.h * 3);
    for y in t.y..t.y + t.h {
        out.extend_from_slice(&rgb[(y * w + t.x) * 3..(y * w + t.x + t.w) * 3]);
    }
    out
}

fn slice<'a>(px: &'a [u8], w: usize, h: usize) -> Result<PixelSlice<'a>> {
    PixelSlice::new(px, w as u32, h as u32, w * 3, PixelDescriptor::RGB8_SRGB).map_err(|e| anyhow!("pixels: {e:?}"))
}

#[derive(Clone, Copy, Debug)]
pub struct Score {
    pub mean: f64,
    pub min: f64,
}

impl Score {
    /// Passes when the average meets the gate and no region is far below it.
    pub fn passes(&self, gate: f64) -> bool {
        self.mean >= gate && self.min >= gate - 4.0
    }
}

/// Precomputed SSIMULACRA2 references of the original's tiles (computed once per photo).
pub struct TileRefs {
    pub tiles: Vec<Tile>,
    refs: Vec<Ssimulacra2Reference>,
}

impl TileRefs {
    pub fn new(rgb: &[u8], w: usize, h: usize) -> Result<TileRefs> {
        let tiles = tiles(w, h);
        let refs = tiles
            .par_iter()
            .map(|t| {
                let c = crop(rgb, w, t);
                Ssimulacra2Reference::new(&slice(&c, t.w, t.h)?).map_err(|e| anyhow!("ssimulacra2: {e:?}"))
            })
            .collect::<Result<_>>()?;
        Ok(TileRefs { tiles, refs })
    }

    /// Scores distorted tiles (same order as `self.tiles`).
    pub fn score(&self, dist: &[Vec<u8>]) -> Result<Score> {
        let s: Vec<f64> = self
            .refs
            .par_iter()
            .zip(self.tiles.par_iter())
            .zip(dist.par_iter())
            .map(|((r, t), d)| r.compare(&slice(d, t.w, t.h)?).map_err(|e| anyhow!("ssimulacra2: {e:?}")))
            .collect::<Result<_>>()?;
        let mean = s.iter().sum::<f64>() / s.len() as f64;
        let min = s.iter().cloned().fold(f64::INFINITY, f64::min);
        Ok(Score { mean: (mean * 100.0).round() / 100.0, min: (min * 100.0).round() / 100.0 })
    }

    /// Scores a full decoded image by cropping the same tiles from it.
    pub fn score_image(&self, rgb: &[u8], w: usize) -> Result<Score> {
        let d: Vec<Vec<u8>> = self.tiles.iter().map(|t| crop(rgb, w, t)).collect();
        self.score(&d)
    }
}

/// VMAF of `distorted` against `reference`; frames are compared 1:1 in display orientation.
pub fn vmaf(
    tools: &Tools,
    distorted: &Path,
    reference: &Path,
    ten_bit: bool,
    big: bool,
    subsample: u64,
    threads: usize,
) -> Result<f64> {
    let fmt = if ten_bit { "yuv420p10le" } else { "yuv420p" };
    let model = if big { "model='version=vmaf_4k_v0.6.1':" } else { "" };
    let graph = format!(
        "[0:v:0]setpts=PTS-STARTPTS,format={fmt}[d];[1:v:0]setpts=PTS-STARTPTS,format={fmt}[r];\
         [d][r]libvmaf={model}n_threads={threads}:n_subsample={subsample}"
    );
    let mut c = tools.ffmpeg_cmd();
    c.args(["-threads", "4", "-i"]).arg(distorted).args(["-threads", "4", "-i"]).arg(reference);
    c.args(["-lavfi", &graph, "-f", "null", "-"]);
    let o = ffmpeg::run(c, Duration::from_secs(4 * 3600))?;
    if o.timed_out {
        bail!("VMAF timed out");
    }
    for line in o.stderr.lines().rev() {
        if let Some(i) = line.find("VMAF score:") {
            let v: f64 = line[i + 11..].trim().split_whitespace().next().unwrap_or("").parse()?;
            return Ok((v * 100.0).round() / 100.0);
        }
    }
    bail!("VMAF failed: {}", ffmpeg::last_line(&o.stderr))
}
