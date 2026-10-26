//! EXIF essentials: orientation, capture time, camera, GPS presence.

use crate::util::parse_datetime_ms;
use exif::{In, Tag, Value};
use std::io::Cursor;

#[derive(Debug, Default, Clone)]
pub struct ExifMeta {
    pub has_exif: bool,
    pub orientation: u8,
    pub taken_at: Option<i64>,
    pub camera: Option<String>,
    pub has_gps: bool,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

fn ascii(f: &exif::Field) -> Option<String> {
    match &f.value {
        Value::Ascii(v) => v.first().map(|b| String::from_utf8_lossy(b).trim().trim_matches('\0').to_string()),
        _ => None,
    }
}

pub fn read(data: &[u8]) -> ExifMeta {
    let mut m = ExifMeta { orientation: 1, ..Default::default() };
    let Ok(ex) = exif::Reader::new().read_from_container(&mut Cursor::new(data)) else { return m };
    m.has_exif = true;
    if let Some(f) = ex.get_field(Tag::Orientation, In::PRIMARY) {
        if let Some(v) = f.value.get_uint(0) {
            if (1..=8).contains(&v) {
                m.orientation = v as u8;
            }
        }
    }
    let dt = [Tag::DateTimeOriginal, Tag::DateTimeDigitized, Tag::DateTime]
        .iter()
        .find_map(|t| ex.get_field(*t, In::PRIMARY).and_then(ascii).and_then(|s| parse_datetime_ms(&s)));
    if let Some(mut t) = dt {
        if let Some(sub) = ex.get_field(Tag::SubSecTimeOriginal, In::PRIMARY).and_then(ascii) {
            let digits: String = sub.chars().filter(|c| c.is_ascii_digit()).take(3).collect();
            if let Ok(v) = digits.parse::<i64>() {
                t += v * 10i64.pow(3 - digits.len() as u32);
            }
        }
        m.taken_at = Some(t);
    }
    let make = ex.get_field(Tag::Make, In::PRIMARY).and_then(ascii).unwrap_or_default();
    let model = ex.get_field(Tag::Model, In::PRIMARY).and_then(ascii).unwrap_or_default();
    let cam = if model.to_ascii_lowercase().starts_with(&make.to_ascii_lowercase()) || make.is_empty() {
        model
    } else {
        format!("{make} {model}")
    };
    if !cam.trim().is_empty() {
        m.camera = Some(cam.trim().to_string());
    }
    m.has_gps = ex.get_field(Tag::GPSLatitude, In::PRIMARY).is_some();
    m.width = ex.get_field(Tag::PixelXDimension, In::PRIMARY).and_then(|f| f.value.get_uint(0));
    m.height = ex.get_field(Tag::PixelYDimension, In::PRIMARY).and_then(|f| f.value.get_uint(0));
    m
}
