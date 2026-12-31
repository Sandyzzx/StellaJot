use std::cmp::Ordering;
use std::collections::HashMap;

use crate::storage::models::SearchHit;

/// 语义补充的余弦相似度阈值（经真实 BGE-small-zh-v1.5 INT8 实测校准）：
/// - 低于此值的弱关联直接丢弃，避免无关查询编造结果；
/// - 当词法检索已命中明确多词结果时，仅补充更高置信度的语义候选，避免同名不同事噪声。
pub const SEMANTIC_THRESHOLD: f32 = 0.50;
pub const SEMANTIC_SUPPLEMENT_THRESHOLD: f32 = 0.62;

/// 通过实时过滤与余弦阈值后的语义候选（由 storage::search 组装）。
#[derive(Debug, Clone)]
pub struct SemanticMatch {
    pub source_kind: String,
    pub source_id: String,
    pub title: String,
    pub snippet: String,
    pub date: Option<String>,
    pub source_version: i64,
    pub similarity: f32,
    pub match_start_byte: Option<usize>,
    pub match_end_byte: Option<usize>,
    pub match_start_utf16: Option<usize>,
    pub match_end_utf16: Option<usize>,
}

pub fn encode_embedding(values: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 4);
    for value in values {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out
}

pub fn decode_embedding(blob: &[u8], dim: usize) -> Option<Vec<f32>> {
    if dim == 0 || blob.len() != dim * 4 {
        return None;
    }
    let mut out = Vec::with_capacity(dim);
    for chunk in blob.chunks_exact(4) {
        let value = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if !value.is_finite() {
            return None;
        }
        out.push(value);
    }
    Some(out)
}

pub fn l2_norm(values: &[f32]) -> f32 {
    let mut sum = 0.0f32;
    for value in values {
        if !value.is_finite() {
            return 0.0;
        }
        sum += value * value;
    }
    sum.sqrt()
}

/// 零堆分配：直接对 LE float32 BLOB 切片与预计算范数的查询向量做余弦相似度计算。
pub fn cosine_similarity_blob(query: &[f32], query_norm: f32, blob: &[u8]) -> Option<f32> {
    if query.is_empty() || !query_norm.is_finite() || query_norm <= 1e-12 || blob.len() != query.len() * 4 {
        return None;
    }
    let mut dot = 0.0f32;
    let mut norm_b = 0.0f32;
    for (left, chunk) in query.iter().zip(blob.chunks_exact(4)) {
        let right = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if !right.is_finite() {
            return None;
        }
        dot += left * right;
        norm_b += right * right;
    }
    if norm_b <= 1e-12 {
        return None;
    }
    let similarity = dot / (query_norm * norm_b.sqrt());
    if similarity.is_finite() {
        Some(similarity.clamp(-1.0, 1.0))
    } else {
        None
    }
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> Option<f32> {
    if a.is_empty() || a.len() != b.len() {
        return None;
    }
    let mut dot = 0.0f32;
    let mut norm_a = 0.0f32;
    let mut norm_b = 0.0f32;
    for (left, right) in a.iter().zip(b.iter()) {
        if !left.is_finite() || !right.is_finite() {
            return None;
        }
        dot += left * right;
        norm_a += left * left;
        norm_b += right * right;
    }
    if norm_a <= 1e-12 || norm_b <= 1e-12 {
        return None;
    }
    let similarity = dot / (norm_a.sqrt() * norm_b.sqrt());
    if similarity.is_finite() {
        Some(similarity.clamp(-1.0, 1.0))
    } else {
        None
    }
}

fn date_cmp_desc(a: &Option<String>, b: &Option<String>) -> Ordering {
    match (a, b) {
        (Some(left), Some(right)) => right.cmp(left),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

struct ScoredHit {
    hit: SearchHit,
    exact: bool,
    lexical_rank: Option<usize>,
    fused: f32,
}

/// RRF + 词法层级融合：
/// - 全串精确命中永远排在最前且保持既有词法顺序；
/// - 非精确命中按 RRF（词法 + 语义）与词法层级（标题命中 > 正文命中）加权；
/// - 语义候选已由调用方按阈值过滤，弱关联不会进入结果。
pub fn fuse_hybrid_hits(
    lexical_hits: Vec<SearchHit>,
    semantic_matches: Vec<SemanticMatch>,
    limit: usize,
) -> Vec<SearchHit> {
    let mut semantic_sorted: Vec<SemanticMatch> = semantic_matches
        .into_iter()
        .filter(|item| item.similarity >= SEMANTIC_THRESHOLD)
        .collect();
    semantic_sorted.sort_by(|a, b| {
        b.similarity
            .partial_cmp(&a.similarity)
            .unwrap_or(Ordering::Equal)
            .then_with(|| date_cmp_desc(&a.date, &b.date))
            .then_with(|| a.source_kind.cmp(&b.source_kind))
            .then_with(|| a.source_id.cmp(&b.source_id))
    });
    let mut semantic_map: HashMap<(String, String), (usize, SemanticMatch)> = HashMap::new();
    for (index, item) in semantic_sorted.into_iter().enumerate() {
        semantic_map.insert(
            (item.source_kind.clone(), item.source_id.clone()),
            (index + 1, item),
        );
    }

    let has_lexical_hits = !lexical_hits.is_empty();
    let mut lexical_map: HashMap<(String, String), (usize, SearchHit)> = HashMap::new();
    let mut order: Vec<(String, String)> = Vec::new();
    for (index, hit) in lexical_hits.into_iter().enumerate() {
        let key = (hit.source_kind.clone(), hit.source_id.clone());
        if !lexical_map.contains_key(&key) {
            order.push(key.clone());
        }
        lexical_map.entry(key).or_insert((index + 1, hit));
    }
    for (key, (_, item)) in &semantic_map {
        if !lexical_map.contains_key(key) {
            if has_lexical_hits && item.similarity < SEMANTIC_SUPPLEMENT_THRESHOLD {
                continue;
            }
            order.push(key.clone());
        }
    }

    let mut scored: Vec<ScoredHit> = Vec::with_capacity(order.len());
    for key in order {
        match (lexical_map.remove(&key), semantic_map.remove(&key)) {
            (Some((lex_rank, mut hit)), semantic) => {
                let exact = hit.exact;
                let similarity = semantic.as_ref().map(|(_, item)| item.similarity);
                hit.match_kind = if exact {
                    "exact".to_string()
                } else if similarity.is_some() {
                    "hybrid".to_string()
                } else {
                    "keyword".to_string()
                };
                hit.semantic_score = similarity;
                let mut fused = 0.0f32;
                if !exact {
                    let tier = match hit.score {
                        0 => 0.01,
                        1 => 0.003,
                        _ => 0.0,
                    };
                    fused += 1.0 / (60.0 + lex_rank as f32) + tier;
                }
                if let Some((sem_rank, item)) = semantic {
                    if hit.match_start_byte.is_none() && item.match_start_byte.is_some() {
                        hit.match_start_byte = item.match_start_byte;
                        hit.match_end_byte = item.match_end_byte;
                        hit.match_start_utf16 = item.match_start_utf16;
                        hit.match_end_utf16 = item.match_end_utf16;
                    }
                    fused += (1.0 / (60.0 + sem_rank as f32) + 0.02 * item.similarity.max(0.0))
                        * 1.25;
                }
                scored.push(ScoredHit {
                    hit,
                    exact,
                    lexical_rank: Some(lex_rank),
                    fused,
                });
            }
            (None, Some((sem_rank, item))) => {
                let fused =
                    (1.0 / (60.0 + sem_rank as f32) + 0.02 * item.similarity.max(0.0)) * 1.25;
                let hit = SearchHit {
                    source_kind: item.source_kind,
                    source_id: item.source_id,
                    title: item.title,
                    snippet: item.snippet,
                    date: item.date,
                    score: 3,
                    source_version: item.source_version,
                    exact: false,
                    match_kind: "semantic".to_string(),
                    semantic_score: Some(item.similarity),
                    match_start_byte: item.match_start_byte,
                    match_end_byte: item.match_end_byte,
                    match_start_utf16: item.match_start_utf16,
                    match_end_utf16: item.match_end_utf16,
                };
                scored.push(ScoredHit {
                    hit,
                    exact: false,
                    lexical_rank: None,
                    fused,
                });
            }
            (None, None) => {}
        }
    }

    scored.sort_by(|a, b| {
        if a.exact != b.exact {
            return if a.exact {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        if a.exact {
            return a
                .lexical_rank
                .unwrap_or(usize::MAX)
                .cmp(&b.lexical_rank.unwrap_or(usize::MAX));
        }
        b.fused
            .partial_cmp(&a.fused)
            .unwrap_or(Ordering::Equal)
            .then_with(|| {
                b.hit
                    .semantic_score
                    .unwrap_or(f32::MIN)
                    .partial_cmp(&a.hit.semantic_score.unwrap_or(f32::MIN))
                    .unwrap_or(Ordering::Equal)
            })
            .then_with(|| date_cmp_desc(&a.hit.date, &b.hit.date))
            .then_with(|| a.hit.source_kind.cmp(&b.hit.source_kind))
            .then_with(|| a.hit.source_id.cmp(&b.hit.source_id))
    });

    scored.truncate(limit);
    scored.into_iter().map(|entry| entry.hit).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(id: &str, score: i64, exact: bool) -> SearchHit {
        SearchHit {
            source_kind: "note".into(),
            source_id: id.into(),
            title: id.into(),
            snippet: id.into(),
            date: Some("2026-12-20".into()),
            score,
            source_version: 1,
            exact,
            match_kind: if exact { "exact".into() } else { "keyword".into() },
            semantic_score: None,
            match_start_byte: None,
            match_end_byte: None,
            match_start_utf16: None,
            match_end_utf16: None,
        }
    }

    fn semantic(id: &str, similarity: f32) -> SemanticMatch {
        SemanticMatch {
            source_kind: "note".into(),
            source_id: id.into(),
            title: id.into(),
            snippet: id.into(),
            date: Some("2026-12-20".into()),
            source_version: 1,
            similarity,
            match_start_byte: None,
            match_end_byte: None,
            match_start_utf16: None,
            match_end_utf16: None,
        }
    }

    #[test]
    fn cosine_and_embedding_roundtrip_validate_corrupt_input() {
        let a = vec![1.0f32, 0.0, 0.0];
        let b = vec![0.0f32, 1.0, 0.0];
        assert_eq!(cosine_similarity(&a, &a), Some(1.0));
        assert_eq!(cosine_similarity(&a, &b), Some(0.0));
        assert!(cosine_similarity(&a, &[0.0, 0.0, 0.0]).is_none());
        assert!(cosine_similarity(&a, &[f32::NAN, 0.0, 0.0]).is_none());
        assert!(cosine_similarity(&a, &[1.0, 0.0]).is_none());
        let blob = encode_embedding(&a);
        assert_eq!(decode_embedding(&blob, 3), Some(a.clone()));
        assert!(decode_embedding(&blob, 2).is_none());
        let mut bad = blob.clone();
        bad[0..4].copy_from_slice(&f32::NAN.to_le_bytes());
        assert!(decode_embedding(&bad, 3).is_none());
    }

    #[test]
    fn exact_hits_stay_first_and_hybrid_beats_weak_lexical() {
        let lexical = vec![hit("exact", 0, true), hit("keyword", 2, false)];
        let semantic = vec![
            semantic("keyword", 0.6),
            semantic("semantic-only", 0.8),
            semantic("weak", 0.47),
        ];
        let fused = fuse_hybrid_hits(lexical, semantic, 10);
        assert_eq!(fused[0].source_id, "exact");
        assert_eq!(fused[0].match_kind, "exact");
        assert_eq!(fused[1].source_id, "keyword");
        assert_eq!(fused[1].match_kind, "hybrid");
        assert!(fused.iter().any(|item| item.source_id == "semantic-only"
            && item.match_kind == "semantic"
            && item.semantic_score.is_some()));
        assert!(!fused.iter().any(|item| item.source_id == "weak"));
        // 语义补充应排到前三条，弱词法命中不会挤掉强语义。
        let semantic_only_pos = fused
            .iter()
            .position(|item| item.source_id == "semantic-only")
            .unwrap();
        assert!(semantic_only_pos < 3);
    }
}
