use crc32fast::Hasher as Crc32Hasher;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

use crate::error::{ApiError, Result};

const SIG_LOCAL_FILE: u32 = 0x0403_4b50;
const SIG_CENTRAL_DIR: u32 = 0x0201_4b50;
const SIG_EOCD: u32 = 0x0605_4b50;
const SIG_ZIP64_EOCD: u32 = 0x0606_4b50;
const SIG_ZIP64_LOCATOR: u32 = 0x0706_4b50;
const ZIP64_EXTRA_ID: u16 = 0x0001;

const METHOD_STORE: u16 = 0;
const METHOD_DEFLATE: u16 = 8;
const FLAG_UTF8: u16 = 1 << 11;
const U32_MAX_U64: u64 = u32::MAX as u64;

/// 防止异常压缩包耗尽磁盘或内存（§3.4）。
const MAX_ZIP_ENTRIES: usize = 100_000;
const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 8 * 1024 * 1024 * 1024; // 8 GiB
const IO_BUF_SIZE: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct ZipEntryInfo {
    pub name: String,
    pub method: u16,
    pub crc32: u32,
    pub compressed_size: u64,
    pub uncompressed_size: u64,
    pub local_header_offset: u64,
}

/// 校验归档内相对路径：拒绝空路径、绝对路径、盘符、反斜杠、`..` 越界段与控制字符。
pub fn validate_archive_name(name: &str) -> Result<()> {
    if name.is_empty() || name.len() > 1024 {
        return Err(ApiError::new("RESTORE_ERROR", "备份包内文件路径长度无效"));
    }
    if name.contains('\\')
        || name.contains('\0')
        || name.contains(':')
        || name.starts_with('/')
        || name.chars().any(|c| c.is_control())
    {
        return Err(ApiError::new(
            "RESTORE_ERROR",
            format!("备份包包含非法路径：{name}"),
        ));
    }
    for segment in name.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份包包含越界路径：{name}"),
            ));
        }
    }
    Ok(())
}

pub fn should_compress_archive_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !(lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".webp")
        || lower.ends_with(".gif")
        || lower.ends_with(".zip"))
}

struct WrittenEntry {
    name: String,
    method: u16,
    crc32: u32,
    compressed_size: u64,
    uncompressed_size: u64,
    local_header_offset: u64,
}

/// 流式单文件 ZIP 写入器（支持 ZIP64 与 UTF-8 文件名）。
pub struct ZipWriter<W: Write + Seek> {
    writer: W,
    entries: Vec<WrittenEntry>,
    seen_names: HashSet<String>,
}

impl<W: Write + Seek> ZipWriter<W> {
    pub fn new(writer: W) -> Self {
        Self {
            writer,
            entries: Vec::new(),
            seen_names: HashSet::new(),
        }
    }

    pub fn add_bytes(&mut self, name: &str, bytes: &[u8], compress: bool) -> Result<(u64, String)> {
        let cursor = io::Cursor::new(bytes);
        self.add_reader(name, cursor, compress)
    }

    pub fn add_file(&mut self, name: &str, path: &Path, compress: bool) -> Result<(u64, String)> {
        let file = File::open(path)?;
        self.add_reader(name, file, compress)
    }

    fn add_reader<R: Read>(
        &mut self,
        name: &str,
        mut reader: R,
        compress: bool,
    ) -> Result<(u64, String)> {
        validate_archive_name(name)?;
        if !self.seen_names.insert(name.to_string()) {
            return Err(ApiError::new(
                "BACKUP_ERROR",
                format!("备份包中存在重名文件：{name}"),
            ));
        }
        let name_bytes = name.as_bytes();
        let method = if compress { METHOD_DEFLATE } else { METHOD_STORE };
        let local_header_offset = self.writer.stream_position()?;

        // 预留 20 字节 ZIP64 extra field，支持任意大文件而不依赖 data descriptor。
        let extra_len: u16 = 20;
        write_local_header(
            &mut self.writer,
            method,
            0,
            U32_MAX_U64 as u32,
            U32_MAX_U64 as u32,
            name_bytes,
            extra_len,
            0,
            0,
        )?;
        let data_start = self.writer.stream_position()?;

        let mut crc = Crc32Hasher::new();
        let mut sha = Sha256::new();
        let mut uncompressed_size: u64 = 0;
        let mut buf = vec![0u8; IO_BUF_SIZE];

        if compress {
            let mut encoder = DeflateEncoder::new(&mut self.writer, Compression::fast());
            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                let chunk = &buf[..n];
                crc.update(chunk);
                sha.update(chunk);
                uncompressed_size = uncompressed_size
                    .checked_add(n as u64)
                    .ok_or_else(|| ApiError::new("BACKUP_ERROR", "备份文件体积溢出"))?;
                encoder.write_all(chunk)?;
            }
            encoder.finish()?;
        } else {
            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                let chunk = &buf[..n];
                crc.update(chunk);
                sha.update(chunk);
                uncompressed_size = uncompressed_size
                    .checked_add(n as u64)
                    .ok_or_else(|| ApiError::new("BACKUP_ERROR", "备份文件体积溢出"))?;
                self.writer.write_all(chunk)?;
            }
        }

        let data_end = self.writer.stream_position()?;
        let compressed_size = data_end - data_start;
        let crc32 = crc.finalize();
        let sha256 = hex_encode(&sha.finalize());

        // 回填 Local File Header 中的 CRC 与大小（含 ZIP64 字段）。
        let use_zip64_sizes = compressed_size >= U32_MAX_U64 || uncompressed_size >= U32_MAX_U64;
        self.writer.seek(SeekFrom::Start(local_header_offset))?;
        write_local_header(
            &mut self.writer,
            method,
            crc32,
            if use_zip64_sizes {
                u32::MAX
            } else {
                compressed_size as u32
            },
            if use_zip64_sizes {
                u32::MAX
            } else {
                uncompressed_size as u32
            },
            name_bytes,
            extra_len,
            uncompressed_size,
            compressed_size,
        )?;
        self.writer.seek(SeekFrom::Start(data_end))?;

        self.entries.push(WrittenEntry {
            name: name.to_string(),
            method,
            crc32,
            compressed_size,
            uncompressed_size,
            local_header_offset,
        });
        Ok((uncompressed_size, sha256))
    }

    pub fn finish(mut self) -> Result<W> {
        let cd_offset = self.writer.stream_position()?;
        for entry in &self.entries {
            write_central_header(&mut self.writer, entry)?;
        }
        let cd_end = self.writer.stream_position()?;
        let cd_size = cd_end - cd_offset;
        let count = self.entries.len() as u64;
        let needs_zip64 = count >= 0xFFFF || cd_size >= U32_MAX_U64 || cd_offset >= U32_MAX_U64;

        if needs_zip64 {
            let z64_eocd_offset = self.writer.stream_position()?;
            // ZIP64 End of Central Directory Record (56 bytes)
            write_u32(&mut self.writer, SIG_ZIP64_EOCD)?;
            write_u64(&mut self.writer, 44)?; // remaining size
            write_u16(&mut self.writer, 45)?; // version made by
            write_u16(&mut self.writer, 45)?; // version needed
            write_u32(&mut self.writer, 0)?; // disk number
            write_u32(&mut self.writer, 0)?; // cd start disk
            write_u64(&mut self.writer, count)?;
            write_u64(&mut self.writer, count)?;
            write_u64(&mut self.writer, cd_size)?;
            write_u64(&mut self.writer, cd_offset)?;

            // ZIP64 End of Central Directory Locator (20 bytes)
            write_u32(&mut self.writer, SIG_ZIP64_LOCATOR)?;
            write_u32(&mut self.writer, 0)?;
            write_u64(&mut self.writer, z64_eocd_offset)?;
            write_u32(&mut self.writer, 1)?;
        }

        // Standard EOCD (22 bytes)
        write_u32(&mut self.writer, SIG_EOCD)?;
        write_u16(&mut self.writer, 0)?;
        write_u16(&mut self.writer, 0)?;
        write_u16(&mut self.writer, count.min(0xFFFF) as u16)?;
        write_u16(&mut self.writer, count.min(0xFFFF) as u16)?;
        write_u32(&mut self.writer, cd_size.min(U32_MAX_U64) as u32)?;
        write_u32(&mut self.writer, cd_offset.min(U32_MAX_U64) as u32)?;
        write_u16(&mut self.writer, 0)?; // comment len
        self.writer.flush()?;
        Ok(self.writer)
    }
}

/// 受控单文件 ZIP 读取器（支持 ZIP64，强制校验越界路径、链接、重名、解压规模与 CRC-32）。
pub struct ZipReader<R: Read + Seek> {
    reader: R,
    entries: HashMap<String, ZipEntryInfo>,
    order: Vec<String>,
}

impl<R: Read + Seek> ZipReader<R> {
    pub fn open(reader: R) -> Result<Self> {
        Self::open_internal(reader, false)
    }

    /// 兼容由 Windows `Compress-Archive` 等工具生成的反斜杠分隔符 ZIP（仅用于更新包解压）；
    /// 将 `\` 规范化为 `/` 后仍执行完整路径安全校验（拒绝盘符、绝对路径、`..`、重名冲突与符号链接）。
    pub fn open_compat_separators(reader: R) -> Result<Self> {
        Self::open_internal(reader, true)
    }

    fn open_internal(mut reader: R, normalize_backslash: bool) -> Result<Self> {
        let file_len = reader.seek(SeekFrom::End(0))?;
        if file_len < 22 {
            return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 文件不完整或已损坏"));
        }
        let search_len = file_len.min(65535 + 22) as usize;
        let search_start = file_len - search_len as u64;
        reader.seek(SeekFrom::Start(search_start))?;
        let mut tail = vec![0u8; search_len];
        reader.read_exact(&mut tail)?;

        let mut eocd_rel: Option<usize> = None;
        for pos in (0..=search_len - 22).rev() {
            if read_u32_le(&tail[pos..pos + 4]) == SIG_EOCD {
                let comment_len = read_u16_le(&tail[pos + 20..pos + 22]) as usize;
                if pos + 22 + comment_len == search_len {
                    eocd_rel = Some(pos);
                    break;
                }
            }
        }
        let eocd_rel = eocd_rel
            .ok_or_else(|| ApiError::new("RESTORE_ERROR", "备份 ZIP 缺少目录尾记录，可能已损坏"))?;
        let eocd_offset = search_start + eocd_rel as u64;
        let eocd = &tail[eocd_rel..eocd_rel + 22];

        let mut total_entries = read_u16_le(&eocd[10..12]) as u64;
        let mut cd_size = read_u32_le(&eocd[12..16]) as u64;
        let mut cd_offset = read_u32_le(&eocd[16..20]) as u64;

        // 检查 ZIP64 EOCD Locator（位于 EOCD 前 20 字节）。
        if eocd_offset >= 20 {
            reader.seek(SeekFrom::Start(eocd_offset - 20))?;
            let mut loc = [0u8; 20];
            reader.read_exact(&mut loc)?;
            if read_u32_le(&loc[0..4]) == SIG_ZIP64_LOCATOR {
                let z64_offset = read_u64_le(&loc[8..16]);
                if z64_offset + 56 > file_len {
                    return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP64 尾记录越界"));
                }
                reader.seek(SeekFrom::Start(z64_offset))?;
                let mut z64 = [0u8; 56];
                reader.read_exact(&mut z64)?;
                if read_u32_le(&z64[0..4]) != SIG_ZIP64_EOCD {
                    return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP64 尾记录签名无效"));
                }
                total_entries = read_u64_le(&z64[32..40]);
                cd_size = read_u64_le(&z64[40..48]);
                cd_offset = read_u64_le(&z64[48..56]);
            }
        }

        if total_entries as usize > MAX_ZIP_ENTRIES {
            return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 内文件数量超出安全上限"));
        }
        if cd_offset
            .checked_add(cd_size)
            .map(|end| end > file_len)
            .unwrap_or(true)
        {
            return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 中央目录越界或损坏"));
        }

        const MAX_CENTRAL_DIR_BYTES: u64 = 64 * 1024 * 1024;
        if cd_size > MAX_CENTRAL_DIR_BYTES {
            return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 中央目录超出安全大小限制"));
        }
        reader.seek(SeekFrom::Start(cd_offset))?;
        let mut cd_buf = vec![0u8; cd_size as usize];
        reader.read_exact(&mut cd_buf)?;

        let mut entries = HashMap::with_capacity(total_entries as usize);
        let mut order = Vec::with_capacity(total_entries as usize);
        let mut total_uncompressed: u64 = 0;
        let mut cursor = 0usize;

        for _ in 0..total_entries {
            if cursor + 46 > cd_buf.len() {
                return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 中央目录截断"));
            }
            if read_u32_le(&cd_buf[cursor..cursor + 4]) != SIG_CENTRAL_DIR {
                return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 中央目录条目损坏"));
            }
            let version_made_by = read_u16_le(&cd_buf[cursor + 4..cursor + 6]);
            let flags = read_u16_le(&cd_buf[cursor + 8..cursor + 10]);
            let method = read_u16_le(&cd_buf[cursor + 10..cursor + 12]);
            let crc32 = read_u32_le(&cd_buf[cursor + 16..cursor + 20]);
            let mut comp_size = read_u32_le(&cd_buf[cursor + 20..cursor + 24]) as u64;
            let mut uncomp_size = read_u32_le(&cd_buf[cursor + 24..cursor + 28]) as u64;
            let name_len = read_u16_le(&cd_buf[cursor + 28..cursor + 30]) as usize;
            let extra_len = read_u16_le(&cd_buf[cursor + 30..cursor + 32]) as usize;
            let comment_len = read_u16_le(&cd_buf[cursor + 32..cursor + 34]) as usize;
            let ext_attrs = read_u32_le(&cd_buf[cursor + 38..cursor + 42]);
            let mut local_offset = read_u32_le(&cd_buf[cursor + 42..cursor + 46]) as u64;

            let name_start = cursor + 46;
            let extra_start = name_start + name_len;
            let next_cursor = extra_start + extra_len + comment_len;
            if next_cursor > cd_buf.len() {
                return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 条目扩展字段越界"));
            }
            if (flags & 0x0001) != 0 {
                return Err(ApiError::new("RESTORE_ERROR", "不支持加密 ZIP 归档格式"));
            }
            if method != METHOD_STORE && method != METHOD_DEFLATE {
                return Err(ApiError::new(
                    "RESTORE_ERROR",
                    format!("备份 ZIP 包含不支持的压缩方式：{method}"),
                ));
            }
            // 拒绝 Unix 符号链接条目（§3.4）。
            let made_by_os = version_made_by >> 8;
            let unix_mode = (ext_attrs >> 16) & 0o170000;
            if (made_by_os == 3 || made_by_os == 19) && unix_mode == 0o120000 {
                return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 包含符号链接，已拒绝恢复"));
            }

            let raw_name = std::str::from_utf8(&cd_buf[name_start..extra_start])
                .map_err(|_| ApiError::new("RESTORE_ERROR", "备份 ZIP 文件名不是合法 UTF-8"))?;
            let name = if normalize_backslash {
                raw_name.replace('\\', "/")
            } else {
                raw_name.to_string()
            };

            // 跳过显式目录占位项，文件项强制路径校验与重名检测。
            if name.ends_with('/') {
                if normalize_backslash {
                    let trimmed = name.trim_end_matches('/');
                    if !trimmed.is_empty() {
                        validate_archive_name(trimmed)?;
                    } else {
                        return Err(ApiError::new(
                            "RESTORE_ERROR",
                            format!("备份包包含非法路径：{raw_name}"),
                        ));
                    }
                }
                cursor = next_cursor;
                continue;
            }
            validate_archive_name(&name)?;
            if entries.contains_key(&name) {
                return Err(ApiError::new(
                    "RESTORE_ERROR",
                    format!("备份 ZIP 存在重名冲突条目：{name}"),
                ));
            }

            // 解析 ZIP64 扩展字段。
            parse_zip64_extra(
                &cd_buf[extra_start..extra_start + extra_len],
                &mut uncomp_size,
                &mut comp_size,
                &mut local_offset,
            )?;

            total_uncompressed = total_uncompressed
                .checked_add(uncomp_size)
                .ok_or_else(|| ApiError::new("RESTORE_ERROR", "备份 ZIP 解压规模异常"))?;
            if total_uncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 解压规模超出安全上限"));
            }
            if local_offset >= file_len {
                return Err(ApiError::new("RESTORE_ERROR", "备份 ZIP 条目偏移越界"));
            }

            entries.insert(
                name.clone(),
                ZipEntryInfo {
                    name: name.clone(),
                    method,
                    crc32,
                    compressed_size: comp_size,
                    uncompressed_size: uncomp_size,
                    local_header_offset: local_offset,
                },
            );
            order.push(name);
            cursor = next_cursor;
        }

        Ok(Self {
            reader,
            entries,
            order,
        })
    }

    pub fn entry_names(&self) -> &[String] {
        &self.order
    }

    pub fn get_entry(&self, name: &str) -> Option<&ZipEntryInfo> {
        self.entries.get(name)
    }

    pub fn read_entry_bytes(&mut self, name: &str, max_bytes: usize) -> Result<Vec<u8>> {
        let entry = self
            .entries
            .get(name)
            .cloned()
            .ok_or_else(|| ApiError::new("RESTORE_ERROR", format!("备份 ZIP 缺少文件：{name}")))?;
        if entry.uncompressed_size > max_bytes as u64 {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份 ZIP 文件过大：{name}"),
            ));
        }
        let mut out = Vec::with_capacity(entry.uncompressed_size as usize);
        self.stream_entry(&entry, &mut out)?;
        Ok(out)
    }

    pub fn extract_entry_to(&mut self, name: &str, dest: &Path) -> Result<(u64, String)> {
        let entry = self
            .entries
            .get(name)
            .cloned()
            .ok_or_else(|| ApiError::new("RESTORE_ERROR", format!("备份 ZIP 缺少文件：{name}")))?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = File::create(dest)?;
        let (written, sha256) = self.stream_entry(&entry, &mut file)?;
        file.flush()?;
        Ok((written, sha256))
    }

    fn stream_entry<W: Write>(&mut self, entry: &ZipEntryInfo, out: &mut W) -> Result<(u64, String)> {
        self.reader
            .seek(SeekFrom::Start(entry.local_header_offset))?;
        let mut lfh = [0u8; 30];
        self.reader.read_exact(&mut lfh)?;
        if read_u32_le(&lfh[0..4]) != SIG_LOCAL_FILE {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份 ZIP 本地文件头损坏：{}", entry.name),
            ));
        }
        let name_len = read_u16_le(&lfh[26..28]) as u64;
        let extra_len = read_u16_le(&lfh[28..30]) as u64;
        let data_offset = entry
            .local_header_offset
            .checked_add(30)
            .and_then(|v| v.checked_add(name_len))
            .and_then(|v| v.checked_add(extra_len))
            .ok_or_else(|| ApiError::new("RESTORE_ERROR", "备份 ZIP 数据偏移溢出"))?;
        self.reader.seek(SeekFrom::Start(data_offset))?;

        let mut limited = (&mut self.reader).take(entry.compressed_size);
        let mut crc = Crc32Hasher::new();
        let mut sha = Sha256::new();
        let mut total_written: u64 = 0;
        let mut buf = vec![0u8; IO_BUF_SIZE];

        if entry.method == METHOD_DEFLATE {
            let mut decoder = DeflateDecoder::new(&mut limited);
            loop {
                let n = decoder.read(&mut buf).map_err(|e| {
                    ApiError::new("RESTORE_ERROR", format!("解压 {} 失败：{e}", entry.name))
                })?;
                if n == 0 {
                    break;
                }
                total_written = total_written
                    .checked_add(n as u64)
                    .ok_or_else(|| ApiError::new("RESTORE_ERROR", "解压字节数溢出"))?;
                if total_written > entry.uncompressed_size {
                    return Err(ApiError::new(
                        "RESTORE_ERROR",
                        format!("备份文件 {} 解压长度超出声明", entry.name),
                    ));
                }
                let chunk = &buf[..n];
                crc.update(chunk);
                sha.update(chunk);
                out.write_all(chunk)?;
            }
        } else {
            loop {
                let n = limited.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                total_written = total_written
                    .checked_add(n as u64)
                    .ok_or_else(|| ApiError::new("RESTORE_ERROR", "读取字节数溢出"))?;
                let chunk = &buf[..n];
                crc.update(chunk);
                sha.update(chunk);
                out.write_all(chunk)?;
            }
        }

        if total_written != entry.uncompressed_size {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份文件 {} 长度不匹配", entry.name),
            ));
        }
        if crc.finalize() != entry.crc32 {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份文件 {} CRC-32 校验失败", entry.name),
            ));
        }
        Ok((total_written, hex_encode(&sha.finalize())))
    }
}

#[allow(clippy::too_many_arguments)]
fn write_local_header<W: Write>(
    w: &mut W,
    method: u16,
    crc32: u32,
    comp_u32: u32,
    uncomp_u32: u32,
    name_bytes: &[u8],
    extra_len: u16,
    uncomp_u64: u64,
    comp_u64: u64,
) -> io::Result<()> {
    write_u32(w, SIG_LOCAL_FILE)?;
    write_u16(w, 45)?; // version needed: 4.5 (ZIP64)
    write_u16(w, FLAG_UTF8)?;
    write_u16(w, method)?;
    write_u16(w, 0)?; // mod time
    write_u16(w, 0x0021)?; // mod date (1980-01-01)
    write_u32(w, crc32)?;
    write_u32(w, comp_u32)?;
    write_u32(w, uncomp_u32)?;
    write_u16(w, name_bytes.len() as u16)?;
    write_u16(w, extra_len)?;
    w.write_all(name_bytes)?;
    // ZIP64 extra block (20 bytes total): header(4) + uncomp(8) + comp(8)
    write_u16(w, ZIP64_EXTRA_ID)?;
    write_u16(w, 16)?;
    write_u64(w, uncomp_u64)?;
    write_u64(w, comp_u64)?;
    Ok(())
}

fn write_central_header<W: Write>(w: &mut W, entry: &WrittenEntry) -> io::Result<()> {
    let name_bytes = entry.name.as_bytes();
    let mut extra = Vec::new();
    let need_uncomp = entry.uncompressed_size >= U32_MAX_U64;
    let need_comp = entry.compressed_size >= U32_MAX_U64;
    let need_offset = entry.local_header_offset >= U32_MAX_U64;
    if need_uncomp || need_comp || need_offset {
        let mut payload = Vec::new();
        if need_uncomp {
            payload.extend_from_slice(&entry.uncompressed_size.to_le_bytes());
        }
        if need_comp {
            payload.extend_from_slice(&entry.compressed_size.to_le_bytes());
        }
        if need_offset {
            payload.extend_from_slice(&entry.local_header_offset.to_le_bytes());
        }
        extra.extend_from_slice(&ZIP64_EXTRA_ID.to_le_bytes());
        extra.extend_from_slice(&(payload.len() as u16).to_le_bytes());
        extra.extend_from_slice(&payload);
    }

    write_u32(w, SIG_CENTRAL_DIR)?;
    write_u16(w, 45)?; // version made by
    write_u16(w, 45)?; // version needed
    write_u16(w, FLAG_UTF8)?;
    write_u16(w, entry.method)?;
    write_u16(w, 0)?;
    write_u16(w, 0x0021)?;
    write_u32(w, entry.crc32)?;
    write_u32(
        w,
        if need_comp {
            u32::MAX
        } else {
            entry.compressed_size as u32
        },
    )?;
    write_u32(
        w,
        if need_uncomp {
            u32::MAX
        } else {
            entry.uncompressed_size as u32
        },
    )?;
    write_u16(w, name_bytes.len() as u16)?;
    write_u16(w, extra.len() as u16)?;
    write_u16(w, 0)?; // comment len
    write_u16(w, 0)?; // disk start
    write_u16(w, 0)?; // internal attrs
    write_u32(w, 0)?; // external attrs
    write_u32(
        w,
        if need_offset {
            u32::MAX
        } else {
            entry.local_header_offset as u32
        },
    )?;
    w.write_all(name_bytes)?;
    w.write_all(&extra)?;
    Ok(())
}

fn parse_zip64_extra(
    extra: &[u8],
    uncomp_size: &mut u64,
    comp_size: &mut u64,
    local_offset: &mut u64,
) -> Result<()> {
    let mut i = 0usize;
    while i + 4 <= extra.len() {
        let id = read_u16_le(&extra[i..i + 2]);
        let size = read_u16_le(&extra[i + 2..i + 4]) as usize;
        i += 4;
        if i + size > extra.len() {
            break;
        }
        if id == ZIP64_EXTRA_ID {
            let mut p = i;
            if *uncomp_size == U32_MAX_U64 && p + 8 <= i + size {
                *uncomp_size = read_u64_le(&extra[p..p + 8]);
                p += 8;
            }
            if *comp_size == U32_MAX_U64 && p + 8 <= i + size {
                *comp_size = read_u64_le(&extra[p..p + 8]);
                p += 8;
            }
            if *local_offset == U32_MAX_U64 && p + 8 <= i + size {
                *local_offset = read_u64_le(&extra[p..p + 8]);
            }
        }
        i += size;
    }
    Ok(())
}

fn write_u16<W: Write>(w: &mut W, v: u16) -> io::Result<()> {
    w.write_all(&v.to_le_bytes())
}

fn write_u32<W: Write>(w: &mut W, v: u32) -> io::Result<()> {
    w.write_all(&v.to_le_bytes())
}

fn write_u64<W: Write>(w: &mut W, v: u64) -> io::Result<()> {
    w.write_all(&v.to_le_bytes())
}

fn read_u16_le(bytes: &[u8]) -> u16 {
    u16::from_le_bytes([bytes[0], bytes[1]])
}

fn read_u32_le(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn read_u64_le(bytes: &[u8]) -> u64 {
    u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ])
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
