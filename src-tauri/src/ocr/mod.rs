pub mod client;
pub mod service;

pub use client::{
    OcrCallError, OcrClient, OcrConfig, OcrHealth, OcrLine, OcrRequestOptions, OcrResult,
    DEFAULT_OCR_TIMEOUT_MS, HOST_TIMEOUT_MARGIN_MS, OCR_PROTOCOL_VERSION,
};
pub use service::OcrService;
