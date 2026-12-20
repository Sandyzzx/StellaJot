#!/usr/bin/env python3
"""Generate the synthetic WP-01 offline-OCR benchmark set for StellaJot.

Renders 27 PNG screenshots with Pillow (Microsoft YaHei) across the five scene families
from StellaJot-v1.2 section 6.3:

  * chat   (6)  WeChat-style conversation screenshots, Chinese + mixed English
  * notice (6)  system / group notifications with multi-line small text at 100/125/150% scale
  * quote  (5)  quotation tables with amounts, decimals, percentages and hedging words
  * dark   (5)  dark-mode screens (light text on dark background)
  * long   (5)  tall screenshots, height 3000-4200 px

Every sample is saved under tests/ocr/samples/ and described in tests/ocr/ground_truth.json.
Output is deterministic: re-running overwrites the same files byte-for-byte.

Usage:
    python tests/ocr/generate_samples.py [--out-dir tests/ocr]
"""

from __future__ import annotations

import argparse
import json
import os
from collections import defaultdict
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_OUT = REPO_ROOT / "tests" / "ocr"
FONT_DIR = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"
REGULAR_FONT = FONT_DIR / "msyh.ttc"
BOLD_FONT = FONT_DIR / "msyhbd.ttc"

_FONT_CACHE: dict[tuple[int, bool], ImageFont.FreeTypeFont] = {}


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    key = (size, bold)
    if key not in _FONT_CACHE:
        path = BOLD_FONT if bold else REGULAR_FONT
        if not path.exists():
            raise FileNotFoundError(f"Required Windows font not found: {path}")
        _FONT_CACHE[key] = ImageFont.truetype(str(path), size)
    return _FONT_CACHE[key]


def norm(text: str) -> str:
    """Whitespace-stripped, case-folded text used for ground-truth self-checks."""
    return "".join(text.split()).lower()


def measure(text: str, size: int, bold: bool = False) -> int:
    dummy = ImageDraw.Draw(Image.new("RGB", (8, 8)))
    return int(round(dummy.textlength(text, font=font(size, bold))))


# --------------------------------------------------------------------------------------
# Scene builders
# --------------------------------------------------------------------------------------


def build_chat(path: Path, title: str, timestamp: str, messages: list[tuple[str, str]]) -> list[str]:
    """WeChat-style screenshot: title bar, centered timestamp, left white / right green bubbles."""
    width = 900
    header_h = 132
    bubble_h = 62
    gap = 30
    msg_font_size = 30
    max_bubble = 660

    bubbles: list[tuple[str, str, int]] = []
    for side, text in messages:
        bubble_w = measure(text, msg_font_size) + 40
        if bubble_w > max_bubble:
            raise ValueError(f"chat bubble too wide ({bubble_w}px): {text}")
        bubbles.append((side, text, bubble_w))

    height = header_h + len(bubbles) * (bubble_h + gap) + 30 + 96
    image = Image.new("RGB", (width, height), (237, 237, 237))
    draw = ImageDraw.Draw(image)

    # Header and timestamp band.
    draw.rectangle([0, 0, width, 92], fill=(247, 247, 247))
    draw.line([(0, 92), (width, 92)], fill=(220, 220, 220), width=1)
    draw.text((width // 2, 42), title, font=font(34, bold=True), fill=(24, 24, 24), anchor="mm")
    draw.text((width // 2, 116), timestamp, font=font(24), fill=(120, 120, 120), anchor="mm")

    lines = [title, timestamp]
    y = 156
    for side, text, bubble_w in bubbles:
        if side == "L":
            avatar_x = 34
            draw.rounded_rectangle([avatar_x, y, avatar_x + 54, y + 54], radius=10, fill=(126, 150, 166))
            bubble_x = avatar_x + 54 + 16
            draw.rounded_rectangle([bubble_x, y, bubble_x + bubble_w, y + bubble_h], radius=12, fill=(255, 255, 255))
            draw.text((bubble_x + 20, y + 13), text, font=font(msg_font_size), fill=(22, 22, 22))
        else:
            avatar_x = width - 34 - 54
            draw.rounded_rectangle([avatar_x, y, avatar_x + 54, y + 54], radius=10, fill=(74, 144, 226))
            bubble_right = avatar_x - 16
            bubble_x = bubble_right - bubble_w
            draw.rounded_rectangle([bubble_x, y, bubble_right, y + bubble_h], radius=12, fill=(149, 236, 105))
            draw.text((bubble_x + 20, y + 13), text, font=font(msg_font_size), fill=(22, 22, 22))

        lines.append(text)
        y += bubble_h + gap

    # Bottom input bar (decorative only, no text).
    draw.rounded_rectangle([28, height - 64, width - 28, height - 18], radius=12, fill=(250, 250, 250), outline=(214, 214, 214))

    image.save(path)
    return lines


def build_notice(path: Path, scale: float, title: str, body: list[str]) -> list[str]:
    """Notification card rendered at 100% / 125% / 150% display scale."""
    s = scale
    width = int(round(900 * s))
    title_size = int(round(34 * s))
    body_size = int(28 * s)
    line_h = int(round(54 * s))
    height = int(round((150 + 58 + len(body) * 54 + 84) * s))

    image = Image.new("RGB", (width, height), (243, 244, 246))
    draw = ImageDraw.Draw(image)

    card_left = int(round(48 * s))
    card_right = width - card_left
    draw.rounded_rectangle(
        [card_left, int(round(56 * s)), card_right, height - int(round(40 * s))],
        radius=int(round(20 * s)),
        fill=(255, 255, 255),
    )
    # Accent chip (decorative, no text).
    draw.rounded_rectangle(
        [card_left + int(28 * s), int(round(88 * s)), card_left + int(84 * s), int(round(100 * s))],
        radius=int(round(6 * s)),
        fill=(102, 92, 241),
    )

    x = card_left + int(round(34 * s))
    y = int(round(128 * s))
    draw.text((x, y), title, font=font(title_size, bold=True), fill=(26, 28, 32))
    y += int(round(62 * s))

    lines = [title]
    for line in body:
        draw.text((x, y), line, font=font(body_size), fill=(40, 42, 48))
        lines.append(line)
        y += line_h

    image.save(path)
    return lines


def build_quote(
    path: Path,
    title: str,
    subtitle: str,
    header: list[str],
    rows: list[list[str]],
    footer: str,
) -> list[str]:
    """Quotation / table screenshot with grid lines and mixed CJK/Latin cells."""
    width = 1040
    margin = 40
    col_widths = [180, 70, 150, 160, 400]
    assert sum(col_widths) == width - 2 * margin, "table columns must fill the content width"

    row_h = 66
    title_size = 40
    subtitle_size = 27
    header_size = 27
    cell_size = 25
    table_top = 186
    height = table_top + row_h * (len(rows) + 1) + 116

    image = Image.new("RGB", (width, height), (255, 255, 255))
    draw = ImageDraw.Draw(image)

    draw.rectangle([0, 0, width, 10], fill=(102, 92, 241))
    draw.text((margin, 46), title, font=font(title_size, bold=True), fill=(24, 24, 28))
    draw.text((margin, 132), subtitle, font=font(subtitle_size), fill=(98, 105, 117))

    lines = [title, subtitle]
    x_edges = [margin]
    for w in col_widths:
        x_edges.append(x_edges[-1] + w)
    table_bottom = table_top + row_h * (len(rows) + 1)

    def draw_row(y: int, cells: list[str], is_header: bool) -> None:
        fill = (236, 238, 244) if is_header else (255, 255, 255)
        draw.rectangle([x_edges[0], y, x_edges[-1], y + row_h], fill=fill)
        size = header_size if is_header else cell_size
        for idx, text in enumerate(cells):
            if not text:
                continue
            tx = x_edges[idx] + 12
            cy = y + row_h // 2
            draw.text((tx, cy), text, font=font(size, bold=is_header), fill=(28, 30, 36), anchor="lm")

    draw_row(table_top, header, is_header=True)
    lines.extend(header)
    for r, row in enumerate(rows):
        assert len(row) == len(header), f"row must have {len(header)} cells: {row}"
        draw_row(table_top + (r + 1) * row_h, row, is_header=False)
        lines.extend(cell for cell in row if cell)

    # Grid lines.
    for x in x_edges:
        draw.line([(x, table_top), (x, table_bottom)], fill=(208, 212, 222), width=1)
    for r in range(len(rows) + 2):
        y = table_top + r * row_h
        draw.line([(x_edges[0], y), (x_edges[-1], y)], fill=(208, 212, 222), width=1)
    # Outer border.
    draw.rectangle([x_edges[0], table_top, x_edges[-1], table_bottom], outline=(180, 186, 198), width=2)

    draw.text((margin, table_bottom + 30), footer, font=font(26), fill=(70, 76, 88))
    lines.append(footer)

    image.save(path)
    return lines


def build_rows(
    path: Path,
    width: int,
    height: int,
    background: tuple[int, int, int],
    rows: list[dict],
    card: tuple[int, int, int, int] | None = None,
    card_fill: tuple[int, int, int] | None = None,
) -> list[str]:
    """Generic screen: optional rounded card plus absolutely positioned text rows."""
    image = Image.new("RGB", (width, height), background)
    draw = ImageDraw.Draw(image)

    if card is not None and card_fill is not None:
        draw.rounded_rectangle(card, radius=22, fill=card_fill)

    lines: list[str] = []
    for row in rows:
        text = row["text"]
        draw.text(
            (row.get("x", 60), row["y"]),
            text,
            font=font(row.get("size", 30), row.get("bold", False)),
            fill=row.get("fill", (236, 238, 242)),
        )
        lines.append(text)

    image.save(path)
    return lines


# --------------------------------------------------------------------------------------
# Sample catalogue
# --------------------------------------------------------------------------------------

LONG_PHRASES = [
    "老王确认报价单，税率暂按 6%",
    "周会时间 2026-12-21 10:30",
    "预算金额 12,800.50 元未确认",
    "李娜负责整理 Meeting Notes",
    "不要对外发送，等待张伟回复",
    "报价单编号 QT-2026-018，折扣 15%",
    "陈工检查合同条款 3.2 节",
    "下周一 16:00 前提交终稿",
    "客户反馈：页面加载速度需优化",
    "风险项：第三方接口延迟待确认",
    "备注：周五 18:00 后不再处理新需求",
    "数据备份保留最近 7 个版本",
]


def build_long(path: Path, width: int, height: int) -> list[str]:
    """Tall screenshot with uniquely numbered rows so chunk-boundary duplicates are detectable."""
    font_size = 30 if width >= 1080 else 28
    x = 44
    first_baseline = 48
    step = 86
    row_count = (height - 60 - first_baseline) // step + 1
    if row_count < 10:
        raise ValueError("long screenshot is too short for its row pitch")

    rows: list[dict] = []
    lines: list[str] = []
    for i in range(row_count):
        if i == 0:
            text = "长截图记录 · 2026-12-20 项目沟通纪要"
        elif i == row_count - 1:
            text = "长图末行：周五 16:00 前回复老王"
        else:
            phrase = LONG_PHRASES[(i - 1) % len(LONG_PHRASES)]
            text = f"{i:02d} {phrase}"
        rows.append({"text": text, "x": x, "y": first_baseline + i * step, "size": font_size, "fill": (30, 32, 38)})
        lines.append(text)

    return build_rows(path, width, height, (244, 245, 247), rows)


def build_catalogue() -> list[dict]:
    """Returns draw instructions for every sample."""
    items: list[dict] = []

    # ---------------- chat (6) ----------------
    chats = [
        (
            "chat_01",
            "张伟",
            "2026-12-18 14:32",
            [
                ("L", "周五 16:00 前请老王确认报价单"),
                ("R", "收到，税率暂按 6% 不要对外说"),
                ("L", "报价单金额 12,800.50 元，未确认"),
                ("R", "OK，我下午 16:00 前回复"),
                ("L", "备注：Meeting 改到周五 15:30"),
            ],
            {
                "name": ["张伟", "老王"],
                "date": ["2026-12-18"],
                "time": ["16:00", "15:30"],
                "amount": ["12,800.50"],
                "percent": ["6%"],
                "qualifier": ["暂按", "不要", "未确认"],
            },
        ),
        (
            "chat_02",
            "项目群(5)",
            "2026-12-19 09:30",
            [
                ("L", "李娜：明天 10:00 前把 PPT 发群里"),
                ("R", "好的，预算 3,200 元那版先不改"),
                ("L", "陈工：确认税率是 13% 还是 6%？"),
                ("R", "暂按 6% 处理，未确认前不要提交"),
                ("L", "收到，deadline 是 2026-12-20 18:00"),
            ],
            {
                "name": ["李娜", "陈工"],
                "date": ["2026-12-20"],
                "time": ["10:00", "18:00"],
                "amount": ["3,200"],
                "percent": ["13%", "6%"],
                "qualifier": ["暂按", "未确认", "不要"],
            },
        ),
        (
            "chat_03",
            "王小明",
            "2026-12-17 20:15",
            [
                ("R", "王小明，合同金额 58,000.00 元对吗？"),
                ("L", "对的，首付 30% 已到账"),
                ("R", "发票抬头写星便签科技可以吗"),
                ("L", "可以，备注：不要写错税号"),
                ("R", "OK，Thanks，明天 09:45 见"),
            ],
            {
                "name": ["王小明"],
                "date": ["2026-12-17"],
                "time": ["09:45"],
                "amount": ["58,000.00"],
                "percent": ["30%"],
                "qualifier": ["不要"],
            },
        ),
        (
            "chat_04",
            "设计评审群(8)",
            "2026-12-16 11:20",
            [
                ("L", "张伟：周五 14:00 评审，Zoom 链接稍后发"),
                ("R", "收到，我把新版 QuickBar 稿先发出来"),
                ("L", "李娜：主色用 #665CF1，不要用红色"),
                ("R", "好的，动效时长 6.4 秒对吧？"),
                ("L", "对，先按 6.4 秒做，待定项周一定"),
            ],
            {
                "name": ["张伟", "李娜"],
                "date": ["2026-12-16"],
                "time": ["14:00"],
                "amount": [],
                "percent": [],
                "qualifier": ["不要", "待定"],
            },
        ),
        (
            "chat_05",
            "财务小周",
            "2026-12-18 17:05",
            [
                ("L", "报销单金额 2,360.80 元，发票未确认"),
                ("R", "我周五 12:00 前补上，谢谢"),
                ("L", "差旅补贴按 150% 还是 100%？"),
                ("R", "暂按 100% 算，不要超标"),
                ("L", "OK，2026-12-22 前提交就行"),
            ],
            {
                "name": ["小周"],
                "date": ["2026-12-22"],
                "time": ["12:00"],
                "amount": ["2,360.80"],
                "percent": ["150%", "100%"],
                "qualifier": ["未确认", "暂按", "不要"],
            },
        ),
        (
            "chat_06",
            "老同学群(12)",
            "2026-12-20 08:05",
            [
                ("L", "周六 18:30 聚餐，人均 128.00 元"),
                ("R", "收到，我带 2 位家属可以吗？"),
                ("L", "可以，地址：星海路 88 号 3 楼"),
                ("R", "OK，不要订太辣的菜"),
                ("L", "没问题，停车票记得留，报销比例 6%"),
            ],
            {
                "name": [],
                "date": ["2026-12-20"],
                "time": ["18:30"],
                "amount": ["128.00"],
                "percent": ["6%"],
                "qualifier": ["不要"],
            },
        ),
    ]
    for sid, title, ts, msgs, keys in chats:
        items.append({"id": sid, "category": "chat", "keys": keys, "build": lambda p, t=title, ts=ts, m=msgs: build_chat(p, t, ts, m)})

    # ---------------- notice (6) : 100% / 125% / 150% ----------------
    notices = [
        (
            "notice_01",
            1.0,
            "系统通知 · 日程提醒",
            [
                "您有一条待办将于周五 16:00 到期",
                "事项：找老王确认报价单（税率暂按 6%）",
                "金额：12,800.50 元，状态：未确认",
                "请勿在未确认前对外发送，谢谢配合。",
                "发送时间：2026-12-18 09:00",
            ],
            {
                "name": ["老王"],
                "date": ["2026-12-18"],
                "time": ["16:00", "09:00"],
                "amount": ["12,800.50"],
                "percent": ["6%"],
                "qualifier": ["暂按", "未确认"],
            },
        ),
        (
            "notice_02",
            1.0,
            "群公告 · 项目周会",
            [
                "本周周会定于 2026-12-21 10:30 举行",
                "地点：三楼 A 会议室，线上会议号 886 120 340",
                "请张伟、李娜、陈工提前准备进度说明",
                "预算上限 50,000.00 元，超出部分不要提交",
                "会议材料请于周日 18:00 前上传，待确认。",
            ],
            {
                "name": ["张伟", "李娜", "陈工"],
                "date": ["2026-12-21"],
                "time": ["10:30", "18:00"],
                "amount": ["50,000.00"],
                "percent": [],
                "qualifier": ["不要", "待确认"],
            },
        ),
        (
            "notice_03",
            1.25,
            "系统更新 · 安全提醒",
            [
                "检测到新设备登录，时间 2026-12-19 21:45",
                "如非本人操作，请立即修改密码并联系管理员",
                "验证码 60 秒内有效，不要转发给任何人",
                "本次登录 IP 归属地：上海，设备：Windows",
            ],
            {
                "name": [],
                "date": ["2026-12-19"],
                "time": ["21:45"],
                "amount": [],
                "percent": [],
                "qualifier": ["不要"],
            },
        ),
        (
            "notice_04",
            1.25,
            "账单通知 · 订阅续费",
            [
                "您的云存储订阅将于 2026-12-25 自动续费",
                "本期费用 298.00 元，优惠 15%，实付 253.30 元",
                "当前套餐：2TB 家庭版，成员 4 人",
                "如需取消，请在 2026-12-24 前操作，逾期未确认。",
            ],
            {
                "name": [],
                "date": ["2026-12-25", "2026-12-24"],
                "time": [],
                "amount": ["298.00", "253.30"],
                "percent": ["15%"],
                "qualifier": ["未确认"],
            },
        ),
        (
            "notice_05",
            1.5,
            "银行通知 · 交易提醒",
            [
                "您尾号 8821 的账户于 2026-12-20 10:15 支出",
                "人民币 12,800.50 元，手续费 0.00 元",
                "交易对手：星海科技有限公司，备注：报价单定金",
                "余额 86,420.30 元，如有疑问请联系客服。",
            ],
            {
                "name": [],
                "date": ["2026-12-20"],
                "time": ["10:15"],
                "amount": ["12,800.50", "0.00", "86,420.30"],
                "percent": [],
                "qualifier": [],
            },
        ),
        (
            "notice_06",
            1.5,
            "日程提醒 · 提前准备",
            [
                "明天 16:00 有一项待办到期：找老王确认报价单",
                "关联来源：周一截图，税率暂按 6%，尚未确认",
                "建议提前 30 分钟提醒，会议链接：stella.example",
                "如需改期，请回复新时间，不要直接删除原记录。",
            ],
            {
                "name": ["老王"],
                "date": [],
                "time": ["16:00"],
                "amount": [],
                "percent": ["6%"],
                "qualifier": ["暂按", "不要"],
            },
        ),
    ]
    for sid, scale, title, body, keys in notices:
        items.append(
            {
                "id": sid,
                "category": "notice",
                "scale": scale,
                "keys": keys,
                "build": lambda p, s=scale, t=title, b=body: build_notice(p, s, t, b),
            }
        )

    # ---------------- quote (5) ----------------
    header = ["项目", "数量", "单价", "金额", "备注"]
    quotes = [
        (
            "quote_01",
            "星海科技报价单",
            "报价日期：2026-12-18  联系人：张伟",
            [
                ["云端存储服务", "10", "1,280.00", "12,800.00", "暂按年付"],
                ["技术支持", "5", "600.00", "3,000.00", "未确认"],
                ["部署实施", "1", "8,500.50", "8,500.50", "不要再打折"],
                ["小计", "", "", "24,300.50", "税率 6%"],
                ["合计", "", "", "25,758.53", "暂按 6% 计税"],
            ],
            "备注：以上金额未确认前请勿对外发送。",
            {
                "name": ["张伟"],
                "date": ["2026-12-18"],
                "time": [],
                "amount": ["1,280.00", "12,800.00", "3,000.00", "8,500.50", "24,300.50", "25,758.53"],
                "percent": ["6%"],
                "qualifier": ["暂按", "未确认", "不要"],
            },
        ),
        (
            "quote_02",
            "办公设备采购清单",
            "日期：2026-12-19  申请人：李娜",
            [
                ["显示器", "4", "1,299.00", "5,196.00", "已确认"],
                ["机械键盘", "6", "459.90", "2,759.40", "未确认"],
                ["人体工学椅", "4", "1,880.00", "7,520.00", "暂按此价"],
                ["运费", "1", "150.00", "150.00", "不要开票"],
                ["合计", "", "", "15,625.40", "含税 13%"],
            ],
            "备注：最终价格以合同为准，未确认项请勿下单。",
            {
                "name": ["李娜"],
                "date": ["2026-12-19"],
                "time": [],
                "amount": ["1,299.00", "5,196.00", "459.90", "2,759.40", "1,880.00", "7,520.00", "15,625.40"],
                "percent": ["13%"],
                "qualifier": ["未确认", "暂按", "不要"],
            },
        ),
        (
            "quote_03",
            "装修工程预算表",
            "日期：2026-12-15  负责人：陈工",
            [
                ["拆旧工程", "1", "3,200.00", "3,200.00", "已确认"],
                ["水电改造", "1", "12,600.50", "12,600.50", "暂按实测"],
                ["墙面刷漆", "2", "2,450.00", "4,900.00", "未确认"],
                ["管理费", "1", "1,035.00", "1,035.00", "比例 5%"],
                ["合计", "", "", "21,735.50", "尾款 30%"],
            ],
            "说明：增项部分暂按 5% 预留，不要口头承诺。",
            {
                "name": ["陈工"],
                "date": ["2026-12-15"],
                "time": [],
                "amount": ["3,200.00", "12,600.50", "4,900.00", "1,035.00", "21,735.50"],
                "percent": ["5%", "30%"],
                "qualifier": ["暂按", "未确认", "不要"],
            },
        ),
        (
            "quote_04",
            "软件订阅续费报价",
            "日期：2026-12-20  对接人：王小明",
            [
                ["团队版席位", "20", "99.00", "1,980.00", "暂按年付"],
                ["高级分析模块", "1", "3,600.00", "3,600.00", "未确认"],
                ["培训服务", "2", "800.00", "1,600.00", "不要默认勾选"],
                ["优惠折扣", "", "", "-718.00", "比例 10%"],
                ["合计", "", "", "6,462.00", "税率 6%"],
            ],
            "备注：续费前请确认席位数量，不要重复下单。",
            {
                "name": ["王小明"],
                "date": ["2026-12-20"],
                "time": [],
                "amount": ["99.00", "1,980.00", "3,600.00", "1,600.00", "-718.00", "6,462.00"],
                "percent": ["10%", "6%"],
                "qualifier": ["暂按", "未确认", "不要"],
            },
        ),
        (
            "quote_05",
            "物流运输费用报价",
            "日期：2026-12-21  联系人：李娜",
            [
                ["干线运输", "3", "1,150.00", "3,450.00", "暂按此价"],
                ["冷链附加", "3", "180.50", "541.50", "未确认"],
                ["装卸费", "6", "75.00", "450.00", "不要另收"],
                ["保险费", "1", "220.00", "220.00", "费率 0.5%"],
                ["合计", "", "", "4,661.50", "含税 9%"],
            ],
            "备注：报价有效期 7 天，未确认前不要安排发车。",
            {
                "name": ["李娜"],
                "date": ["2026-12-21"],
                "time": [],
                "amount": ["1,150.00", "3,450.00", "180.50", "541.50", "75.00", "450.00", "220.00", "4,661.50"],
                "percent": ["0.5%", "9%"],
                "qualifier": ["暂按", "未确认", "不要"],
            },
        ),
    ]
    for sid, title, subtitle, rows, footer, keys in quotes:
        items.append(
            {
                "id": sid,
                "category": "quote",
                "keys": keys,
                "build": lambda p, t=title, st=subtitle, r=rows, f=footer: build_quote(p, t, st, header, r, f),
            }
        )

    # ---------------- dark (5) ----------------
    d_primary = (236, 238, 242)
    d_secondary = (181, 181, 196)
    d_accent = (170, 164, 255)

    dark = [
        {
            "id": "dark_01",
            "width": 900,
            "height": 860,
            "bg": (26, 28, 36),
            "card": (40, 160, 860, 820),
            "card_fill": (42, 45, 58),
            "rows": [
                {"text": "2026-12-18 22:10", "x": 64, "y": 54, "size": 24, "fill": d_secondary},
                {"text": "老王", "x": 64, "y": 100, "size": 38, "bold": True, "fill": d_primary},
                {"text": "明天 16:00 前确认报价单，税率暂按 6%", "x": 64, "y": 214, "size": 30, "fill": d_primary},
                {"text": "好的，金额 12,800.50 元不要写错", "x": 64, "y": 318, "size": 30, "fill": d_primary},
                {"text": "OK，未确认前我不会发出去", "x": 64, "y": 422, "size": 30, "fill": d_primary},
                {"text": "晚安，明天见", "x": 64, "y": 526, "size": 30, "fill": d_primary},
            ],
            "keys": {
                "name": ["老王"],
                "date": ["2026-12-18"],
                "time": ["16:00"],
                "amount": ["12,800.50"],
                "percent": ["6%"],
                "qualifier": ["暂按", "不要", "未确认"],
            },
        },
        {
            "id": "dark_02",
            "width": 900,
            "height": 780,
            "bg": (22, 24, 32),
            "card": (48, 56, 852, 724),
            "card_fill": (36, 39, 52),
            "rows": [
                {"text": "系统通知 · 低电量模式", "x": 84, "y": 98, "size": 34, "bold": True, "fill": d_primary},
                {"text": "已开启低电量模式，屏幕亮度降至 60%", "x": 84, "y": 190, "size": 28, "fill": d_primary},
                {"text": "后台同步已暂停，剩余电量 23%", "x": 84, "y": 254, "size": 28, "fill": d_primary},
                {"text": "预计可用时间 3 小时 20 分，是否继续？", "x": 84, "y": 318, "size": 28, "fill": d_primary},
                {"text": "本月流量已用 85%，超出后暂按 1.00 元/MB 计费", "x": 84, "y": 382, "size": 28, "fill": d_primary},
                {"text": "设置时间：2026-12-20 22:40", "x": 84, "y": 470, "size": 26, "fill": d_secondary},
            ],
            "keys": {
                "name": [],
                "date": ["2026-12-20"],
                "time": ["22:40"],
                "amount": ["1.00"],
                "percent": ["60%", "23%", "85%"],
                "qualifier": ["暂按"],
            },
        },
        {
            "id": "dark_03",
            "width": 900,
            "height": 860,
            "bg": (30, 31, 38),
            "card": (44, 52, 856, 800),
            "card_fill": (40, 42, 52),
            "rows": [
                {"text": "设置 · 个人助手", "x": 80, "y": 96, "size": 36, "bold": True, "fill": d_primary},
                {"text": "AI 介入模式：按需模式", "x": 80, "y": 196, "size": 30, "fill": d_primary},
                {"text": "自动处理 OCR 文字：未开启", "x": 80, "y": 272, "size": 30, "fill": d_primary},
                {"text": "静默时段：21:00 至 08:30", "x": 80, "y": 348, "size": 30, "fill": d_primary},
                {"text": "每日自动调用上限：20 次", "x": 80, "y": 424, "size": 30, "fill": d_primary},
                {"text": "OCR 每月额度已用 12.5%，剩余 87.5%", "x": 80, "y": 500, "size": 30, "fill": d_primary},
                {"text": "存储占用 2.4 GB，暂不清理缓存", "x": 80, "y": 576, "size": 30, "fill": d_primary},
                {"text": "当前版本 1.2.0，检查更新", "x": 80, "y": 652, "size": 30, "fill": d_accent},
            ],
            "keys": {
                "name": [],
                "date": [],
                "time": ["21:00", "08:30"],
                "amount": [],
                "percent": ["12.5%", "87.5%"],
                "qualifier": ["暂不"],
            },
        },
        {
            "id": "dark_04",
            "width": 900,
            "height": 820,
            "bg": (24, 25, 32),
            "card": (46, 50, 854, 766),
            "card_fill": (37, 40, 54),
            "rows": [
                {"text": "订单详情", "x": 84, "y": 94, "size": 36, "bold": True, "fill": d_primary},
                {"text": "订单编号：SJ-2026-1218-0042", "x": 84, "y": 188, "size": 28, "fill": d_secondary},
                {"text": "商品：星便签年度会员", "x": 84, "y": 256, "size": 30, "fill": d_primary},
                {"text": "原价 198.00 元，优惠 15%，实付 168.30 元", "x": 84, "y": 334, "size": 30, "fill": d_primary},
                {"text": "支付时间：2026-12-18 16:00:05", "x": 84, "y": 412, "size": 28, "fill": d_primary},
                {"text": "备注：发票未确认，不要重复提交", "x": 84, "y": 490, "size": 30, "fill": d_accent},
            ],
            "keys": {
                "name": [],
                "date": ["2026-12-18"],
                "time": ["16:00"],
                "amount": ["198.00", "168.30"],
                "percent": ["15%"],
                "qualifier": ["未确认", "不要"],
            },
        },
        {
            "id": "dark_05",
            "width": 900,
            "height": 800,
            "bg": (22, 23, 30),
            "card": (44, 56, 856, 744),
            "card_fill": (34, 37, 50),
            "rows": [
                {"text": "周五 16:00 截止", "x": 80, "y": 108, "size": 46, "bold": True, "fill": d_accent},
                {"text": "找老王确认报价单，税率暂按 6%", "x": 80, "y": 222, "size": 30, "fill": d_primary},
                {"text": "金额 12,800.50 元，状态：未确认", "x": 80, "y": 300, "size": 30, "fill": d_primary},
                {"text": "提醒：提前 30 分钟", "x": 80, "y": 378, "size": 30, "fill": d_primary},
                {"text": "备注：不要转发给客户", "x": 80, "y": 456, "size": 30, "fill": d_primary},
            ],
            "keys": {
                "name": ["老王"],
                "date": [],
                "time": ["16:00"],
                "amount": ["12,800.50"],
                "percent": ["6%"],
                "qualifier": ["暂按", "未确认", "不要"],
            },
        },
    ]
    for spec in dark:
        items.append(
            {
                "id": spec["id"],
                "category": "dark",
                "keys": spec["keys"],
                "build": lambda p, s=spec: build_rows(p, s["width"], s["height"], s["bg"], s["rows"], s["card"], s["card_fill"]),
            }
        )

    # ---------------- long (5) ----------------
    long_specs = [
        ("long_01", 900, 3000),
        ("long_02", 1080, 3200),
        ("long_03", 900, 3600),
        ("long_04", 1080, 3900),
        ("long_05", 900, 4200),
    ]
    long_candidates = {
        "name": ["老王", "李娜", "张伟", "陈工"],
        "date": ["2026-12-20", "2026-12-21"],
        "time": ["16:00", "10:30", "18:00"],
        "amount": ["12,800.50"],
        "percent": ["6%", "15%"],
        "qualifier": ["暂按", "未确认", "不要"],
    }
    for sid, lw, lh in long_specs:
        items.append(
            {
                "id": sid,
                "category": "long",
                "long_size": [lw, lh],
                "long_candidates": long_candidates,
                "build": lambda p, w=lw, h=lh: build_long(p, w, h),
            }
        )

    return items


CATEGORY_LABELS = {
    "chat": "微信聊天截图",
    "notice": "系统/群通知",
    "quote": "报价单/表格",
    "dark": "深色模式界面",
    "long": "纵向长截图",
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT), help="output directory (default: tests/ocr)")
    args = parser.parse_args()

    out_dir = Path(args.out_dir).resolve()
    samples_dir = out_dir / "samples"
    samples_dir.mkdir(parents=True, exist_ok=True)

    # Remove stale PNGs so the directory always matches ground_truth.json.
    for old in samples_dir.glob("*.png"):
        old.unlink()

    catalogue = build_catalogue()
    samples_meta: list[dict] = []
    seen_ids: set[str] = set()

    for item in catalogue:
        sid = item["id"]
        if sid in seen_ids:
            raise ValueError(f"duplicate sample id: {sid}")
        seen_ids.add(sid)

        file_path = samples_dir / f"{sid}.png"
        lines: list[str] = item["build"](file_path)

        with Image.open(file_path) as image:
            width, height = image.size

        # Ground-truth self checks. Quotation tables legitimately repeat values (e.g. when
        # quantity is 1 the unit price equals the line amount), so uniqueness is enforced on
        # the prose-like categories and on long screenshots used for boundary checks.
        if item["category"] != "quote" and len(lines) != len(set(lines)):
            raise ValueError(f"{sid}: duplicate ground-truth lines")
        joined = norm("".join(lines))

        if item["category"] == "long":
            keys = {
                group: [token for token in candidates if norm(token) in joined]
                for group, candidates in item["long_candidates"].items()
            }
        else:
            keys = item["keys"]

        for group, values in keys.items():
            for token in values:
                if norm(token) not in joined:
                    raise ValueError(f"{sid}: key field '{token}' ({group}) is not present in the ground-truth lines")

        entry: dict = {
            "id": sid,
            "file": f"samples/{sid}.png",
            "category": item["category"],
            "category_label": CATEGORY_LABELS[item["category"]],
            "width": width,
            "height": height,
            "lines": lines,
            "key_fields": keys,
        }
        if "scale" in item:
            entry["scale"] = item["scale"]
        if item["category"] == "long":
            entry["long_size"] = item["long_size"]
        samples_meta.append(entry)

        print(f"  {sid:<11} {item['category']:<6} {width}x{height}  lines={len(lines):<3} keys={sum(len(v) for v in keys.values())}")

    counts: dict[str, int] = defaultdict(int)
    for entry in samples_meta:
        counts[entry["category"]] += 1

    ground_truth = {
        "schema_version": 1,
        "description": "StellaJot WP-01 synthetic OCR benchmark set (see tests/ocr/generate_samples.py)",
        "generator": "tests/ocr/generate_samples.py",
        "font": {"regular": REGULAR_FONT.name, "bold": BOLD_FONT.name},
        "categories": {cat: {"label": CATEGORY_LABELS[cat], "count": counts[cat]} for cat in CATEGORY_LABELS},
        "total_samples": len(samples_meta),
        "samples": samples_meta,
    }
    gt_path = out_dir / "ground_truth.json"
    gt_path.write_text(json.dumps(ground_truth, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(f"\nGenerated {len(samples_meta)} samples ({dict(counts)})")
    print(f"Ground truth: {gt_path}")
    # Minimum coverage guard from the WP-01 brief: >= 25 samples, >= 5 per category.
    assert len(samples_meta) >= 25, "at least 25 samples are required"
    for cat in CATEGORY_LABELS:
        assert counts[cat] >= 5, f"category {cat} needs at least 5 samples"
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
