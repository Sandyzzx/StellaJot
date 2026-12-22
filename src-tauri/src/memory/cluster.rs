//! 第三阶段（三 · 自然关联）：本地主题聚类与事项时间线。
//!
//! 纯本地只读聚合：每次按当前有效向量实时计算，随时可重建；
//! 绝不修改原件、自动合并记录或创建永久分类。用户的改名/隐藏选择保存在
//! `memory_topic_overrides`，忽略记录对保存在 `memory_feedback`，两者都会进入备份。

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};
use crate::memory::hybrid::cosine_similarity;
use crate::memory::related::{
    first_line, is_pair_dismissed, load_dismissed_pairs, load_live_vector_records,
    read_memory_switches, truncate_chars, LiveVectorRecord, PairKey, RecordKey,
};
use crate::memory::MemoryService;
use crate::storage::models::DomainEvent;
use crate::storage::Database;
use crate::util::sha256_hex;

/// 簇内至少存在一条相似度达到此阈值的连边。
pub const CLUSTER_THRESHOLD: f32 = 0.62;
/// 两个簇之间的平均链接相似度达到此阈值才允许合并。
pub const CLUSTER_AVG_LINK_THRESHOLD: f32 = 0.58;

const CLUSTER_DEFAULT_LIMIT: i64 = 20;
const CLUSTER_MAX_LIMIT: i64 = 50;
const CLUSTER_CANDIDATE_LIMIT: i64 = 500;
const AUTO_TITLE_MAX_CHARS: usize = 18;

/// 事项时间线条目（按日期升序展示）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryTimelineEntry {
    pub source_kind: String,
    pub source_id: String,
    pub note_id: Option<String>,
    pub title: String,
    pub snippet: String,
    pub date: Option<String>,
    pub created_at: i64,
    /// 待办状态（`open` / `done` / `archived`）；便签与附件为空。
    pub status: Option<String>,
}

/// 一个本地聚合主题（仅包含至少两条不同逻辑记录，无中心主题的碎片保持独立）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCluster {
    pub cluster_key: String,
    pub title: String,
    pub record_count: i64,
    pub todo_count: i64,
    pub first_date: Option<String>,
    pub latest_date: Option<String>,
    pub latest_updated_at: i64,
    pub timeline: Vec<MemoryTimelineEntry>,
}

/// 主题脉络响应；关闭推荐或未安装增强包时 `enabled=false, clusters=[], mutedCount=0`。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryClustersResponse {
    pub enabled: bool,
    pub clusters: Vec<MemoryCluster>,
    pub muted_count: i64,
}

fn date_asc_cmp(left: &Option<String>, right: &Option<String>) -> Ordering {
    match (left, right) {
        (Some(left), Some(right)) => left.cmp(right),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

fn date_desc_cmp(left: &Option<String>, right: &Option<String>) -> Ordering {
    match (left, right) {
        (Some(left), Some(right)) => right.cmp(left),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

fn logical_owner(record: &LiveVectorRecord) -> RecordKey {
    match &record.note_id {
        Some(note_id) if !note_id.trim().is_empty() => ("note".to_string(), note_id.clone()),
        _ => (record.source_kind.clone(), record.source_id.clone()),
    }
}

fn auto_title(representative: &LiveVectorRecord) -> String {
    let title_line = first_line(&representative.raw_title);
    let body_line = first_line(&representative.raw_text);
    let source = if !title_line.is_empty() {
        title_line
    } else if !body_line.is_empty() {
        body_line
    } else if !representative.title.trim().is_empty() {
        representative.title.trim().to_string()
    } else {
        "相关记录".to_string()
    };
    let truncated = truncate_chars(&source, AUTO_TITLE_MAX_CHARS);
    if truncated.trim().is_empty() {
        "相关记录".to_string()
    } else {
        truncated
    }
}

fn centrality(members: &[usize], index: usize, sim: &[Vec<f32>]) -> f32 {
    members
        .iter()
        .filter(|&&other| other != index)
        .map(|&other| sim[index][other].max(0.0))
        .sum()
}

fn representative_index(
    members: &[usize],
    records: &[LiveVectorRecord],
    sim: &[Vec<f32>],
) -> usize {
    let mut best = members[0];
    let mut best_score = f32::NEG_INFINITY;
    for &index in members {
        let score = centrality(members, index, sim);
        let replace = match score.total_cmp(&best_score) {
            Ordering::Greater => true,
            Ordering::Equal => {
                let current_key = (&records[index].source_kind, &records[index].source_id);
                let best_key = (&records[best].source_kind, &records[best].source_id);
                current_key < best_key
            }
            Ordering::Less => false,
        };
        if replace {
            best = index;
            best_score = score;
        }
    }
    best
}

fn deterministic_cluster_key(
    members: &[usize],
    records: &[LiveVectorRecord],
    sim: &[Vec<f32>],
) -> String {
    let mut core: Vec<(f32, String)> = members
        .iter()
        .map(|&index| {
            let record = &records[index];
            (
                centrality(members, index, sim),
                format!("{}:{}", record.source_kind, record.source_id),
            )
        })
        .collect();
    core.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    core.truncate(5);
    let mut ids: Vec<String> = core.into_iter().map(|(_, key)| key).collect();
    ids.sort();
    let digest = sha256_hex(ids.join("|").as_bytes());
    format!("topic-{}", &digest[..16])
}

struct BuiltCluster {
    cluster_key: String,
    auto_title: String,
    record_count: i64,
    todo_count: i64,
    first_date: Option<String>,
    latest_date: Option<String>,
    latest_updated_at: i64,
    timeline: Vec<MemoryTimelineEntry>,
}

fn agglomerate(records: &[LiveVectorRecord], dismissed: &HashSet<PairKey>) -> Vec<BuiltCluster> {
    let n = records.len();
    if n < 2 {
        return Vec::new();
    }
    let mut sim = vec![vec![-2.0f32; n]; n];
    for i in 0..n {
        sim[i][i] = 1.0;
        for j in (i + 1)..n {
            let value = cosine_similarity(&records[i].vector, &records[j].vector).unwrap_or(-2.0);
            sim[i][j] = value;
            sim[j][i] = value;
        }
    }
    let mut members: Vec<Vec<usize>> = (0..n).map(|index| vec![index]).collect();
    let mut active: Vec<usize> = (0..n).collect();
    let mut sum = vec![vec![0.0f32; n]; n];
    let mut max_edge = vec![vec![-2.0f32; n]; n];
    let mut dismissed_cross = vec![vec![0u32; n]; n];
    for i in 0..n {
        let left_key: RecordKey = (records[i].source_kind.clone(), records[i].source_id.clone());
        for j in (i + 1)..n {
            sum[i][j] = sim[i][j];
            sum[j][i] = sim[i][j];
            max_edge[i][j] = sim[i][j];
            max_edge[j][i] = sim[i][j];
            let right_key: RecordKey =
                (records[j].source_kind.clone(), records[j].source_id.clone());
            if is_pair_dismissed(dismissed, &left_key, &right_key) {
                dismissed_cross[i][j] = 1;
                dismissed_cross[j][i] = 1;
            }
        }
    }

    loop {
        let mut best: Option<(usize, usize, f32)> = None;
        for ai in 0..active.len() {
            for bi in (ai + 1)..active.len() {
                let left = active[ai];
                let right = active[bi];
                if dismissed_cross[left][right] > 0 {
                    continue;
                }
                let pair_count = (members[left].len() * members[right].len()) as f32;
                if pair_count <= 0.0 {
                    continue;
                }
                let average = sum[left][right] / pair_count;
                if average < CLUSTER_AVG_LINK_THRESHOLD
                    || max_edge[left][right] < CLUSTER_THRESHOLD
                {
                    continue;
                }
                let better = match best {
                    None => true,
                    Some((best_left, best_right, best_avg)) => {
                        match average.total_cmp(&best_avg) {
                            Ordering::Greater => true,
                            Ordering::Equal => (left, right) < (best_left, best_right),
                            Ordering::Less => false,
                        }
                    }
                };
                if better {
                    best = Some((left, right, average));
                }
            }
        }
        let Some((left, right, _)) = best else {
            break;
        };
        let right_members = std::mem::take(&mut members[right]);
        members[left].extend(right_members);
        for &other in &active {
            if other == left || other == right {
                continue;
            }
            sum[left][other] += sum[right][other];
            sum[other][left] = sum[left][other];
            max_edge[left][other] = max_edge[left][other].max(max_edge[right][other]);
            max_edge[other][left] = max_edge[left][other];
            dismissed_cross[left][other] += dismissed_cross[right][other];
            dismissed_cross[other][left] = dismissed_cross[left][other];
        }
        active.retain(|&cluster| cluster != right);
    }

    let mut built = Vec::new();
    for root in active {
        let cluster_members = &members[root];
        if cluster_members.len() < 2 {
            continue;
        }
        // 只保留至少两条不同逻辑记录的簇：一条便签与其自身附件/待办不算跨记录主题。
        let mut owners: HashSet<RecordKey> = HashSet::new();
        for &index in cluster_members {
            owners.insert(logical_owner(&records[index]));
        }
        if owners.len() < 2 {
            continue;
        }
        let representative = representative_index(cluster_members, records, &sim);
        let cluster_key = deterministic_cluster_key(cluster_members, records, &sim);
        let auto_title = auto_title(&records[representative]);
        let mut ordered = cluster_members.clone();
        ordered.sort_by(|&a, &b| {
            date_asc_cmp(&records[a].date, &records[b].date)
                .then_with(|| records[a].created_at.cmp(&records[b].created_at))
                .then_with(|| records[a].source_kind.cmp(&records[b].source_kind))
                .then_with(|| records[a].source_id.cmp(&records[b].source_id))
        });
        let mut first_date: Option<String> = None;
        let mut latest_date: Option<String> = None;
        let mut latest_updated_at = 0i64;
        let mut todo_count = 0i64;
        let mut timeline = Vec::with_capacity(ordered.len());
        for &index in &ordered {
            let record = &records[index];
            if let Some(date) = &record.date {
                if first_date
                    .as_ref()
                    .map(|current| date < current)
                    .unwrap_or(true)
                {
                    first_date = Some(date.clone());
                }
                if latest_date
                    .as_ref()
                    .map(|current| date > current)
                    .unwrap_or(true)
                {
                    latest_date = Some(date.clone());
                }
            }
            latest_updated_at = latest_updated_at.max(record.activity_at);
            if record.source_kind == "item" && record.item_kind.as_deref() == Some("todo") {
                todo_count += 1;
            }
            timeline.push(MemoryTimelineEntry {
                source_kind: record.source_kind.clone(),
                source_id: record.source_id.clone(),
                note_id: record.note_id.clone(),
                title: record.title.clone(),
                snippet: record.snippet.clone(),
                date: record.date.clone(),
                created_at: record.created_at,
                status: record.status.clone(),
            });
        }
        built.push(BuiltCluster {
            cluster_key,
            auto_title,
            record_count: cluster_members.len() as i64,
            todo_count,
            first_date,
            latest_date,
            latest_updated_at,
            timeline,
        });
    }
    built
}

/// 列出本地主题聚类与事项时间线（只读、可随时重建）。
pub fn list_memory_clusters(
    db: &Database,
    memory: &MemoryService,
    limit: Option<i64>,
) -> Result<MemoryClustersResponse> {
    let disabled = MemoryClustersResponse {
        enabled: false,
        clusters: Vec::new(),
        muted_count: 0,
    };
    if !memory.pack_installed() {
        return Ok(disabled);
    }
    let (memory_enabled, recommend_enabled, _) = read_memory_switches(db)?;
    if !memory_enabled || !recommend_enabled {
        return Ok(disabled);
    }
    let (model_id, dim) = memory.model_identity(db)?;
    if dim == 0 {
        return Ok(MemoryClustersResponse {
            enabled: true,
            clusters: Vec::new(),
            muted_count: 0,
        });
    }
    let (records, dismissed, overrides) = db.with_conn(|conn| {
        let records = load_live_vector_records(
            conn,
            &model_id,
            dim,
            "activity_at DESC, d.id DESC",
            Some(CLUSTER_CANDIDATE_LIMIT),
        )?;
        let dismissed = load_dismissed_pairs(conn)?;
        let mut overrides: HashMap<String, (Option<String>, bool)> = HashMap::new();
        let mut stmt =
            conn.prepare("SELECT cluster_key, custom_title, muted FROM memory_topic_overrides")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        for row in rows {
            let (key, title, muted) = row?;
            overrides.insert(key, (title, muted != 0));
        }
        Ok((records, dismissed, overrides))
    })?;

    let raw_clusters = agglomerate(&records, &dismissed);
    let mut muted_count = 0i64;
    let mut clusters: Vec<MemoryCluster> = Vec::new();
    for built in raw_clusters {
        let override_entry = overrides.get(&built.cluster_key);
        if override_entry.map(|(_, muted)| *muted).unwrap_or(false) {
            muted_count += 1;
            continue;
        }
        let title = override_entry
            .and_then(|(custom_title, _)| custom_title.as_ref())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or(built.auto_title);
        clusters.push(MemoryCluster {
            cluster_key: built.cluster_key,
            title,
            record_count: built.record_count,
            todo_count: built.todo_count,
            first_date: built.first_date,
            latest_date: built.latest_date,
            latest_updated_at: built.latest_updated_at,
            timeline: built.timeline,
        });
    }
    clusters.sort_by(|a, b| {
        date_desc_cmp(&a.latest_date, &b.latest_date)
            .then_with(|| b.latest_updated_at.cmp(&a.latest_updated_at))
            .then_with(|| a.cluster_key.cmp(&b.cluster_key))
    });
    let limit = limit
        .unwrap_or(CLUSTER_DEFAULT_LIMIT)
        .clamp(1, CLUSTER_MAX_LIMIT) as usize;
    clusters.truncate(limit);
    Ok(MemoryClustersResponse {
        enabled: true,
        clusters,
        muted_count,
    })
}

/// 保存用户对某个主题的内联改名或隐藏选择（幂等 operationId）。
pub fn update_memory_cluster(
    db: &Database,
    operation_id: &str,
    cluster_key: &str,
    custom_title: Option<String>,
    muted: Option<bool>,
) -> Result<bool> {
    let key = cluster_key.trim();
    if key.is_empty() {
        return Err(ApiError::validation("clusterKey 不能为空"));
    }
    let key = key.to_string();
    // None = 保留原值；Some("") = 清除自定义标题恢复自动标题。
    let custom: Option<Option<String>> = custom_title.map(|value| {
        let trimmed = value.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    });
    db.execute_idempotent::<bool, _>(operation_id, "user", move |tx, _op, _batch| {
        let existing: Option<(Option<String>, i64)> = tx
            .query_row(
                "SELECT custom_title, muted FROM memory_topic_overrides WHERE cluster_key = ?1",
                params![key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let (existing_title, existing_muted) = match existing {
            Some((title, muted)) => (title, muted != 0),
            None => (None, false),
        };
        let next_title = match &custom {
            Some(value) => value.clone(),
            None => existing_title,
        };
        let next_muted = muted.unwrap_or(existing_muted);
        let events: Vec<DomainEvent> = Vec::new();
        if next_title.is_none() && !next_muted {
            tx.execute(
                "DELETE FROM memory_topic_overrides WHERE cluster_key = ?1",
                params![key],
            )?;
            return Ok((true, events));
        }
        tx.execute(
            "INSERT INTO memory_topic_overrides(cluster_key, custom_title, muted, updated_at)
             VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(cluster_key) DO UPDATE SET
               custom_title = excluded.custom_title,
               muted = excluded.muted,
               updated_at = excluded.updated_at",
            params![
                key,
                next_title,
                if next_muted { 1i64 } else { 0i64 },
                crate::util::now_ms()
            ],
        )?;
        Ok((true, events))
    })
}
