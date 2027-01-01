import { vi } from "vitest";
import { setEventSubscriber, setRuntimeApi } from "../ipc/client";
import type {
  Attachment,
  Draft,
  Item,
  MemoryStatus,
  Note,
  OcrHealth,
  ParseResult,
  SearchResponse,
  SettingEntry,
  TodayItem,
  TodayView,
} from "../ipc/types";

export type MockApi = Record<string, ReturnType<typeof vi.fn>>;

export function installApi(mocks: Record<string, unknown>): Record<string, ReturnType<typeof vi.fn>> {
  setEventSubscriber(() => Promise.resolve(() => undefined));
  setRuntimeApi(mocks as never);
  return mocks as Record<string, ReturnType<typeof vi.fn>>;
}

export function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: "note-1",
    title: "报价单确认",
    body: "周五 16:00 前请老王确认报价单，税率暂按 6%。",
    day: "2026-12-21",
    color: "ivory",
    localOnly: false,
    searchable: true,
    version: 1,
    createdAt: 1_795_000_000_000,
    updatedAt: 1_795_000_000_000,
    deletedAt: null,
    ...overrides,
  };
}

export function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: "item-1",
    noteId: "note-1",
    kind: "todo",
    title: "确认报价单",
    originalDay: "2026-12-21",
    planDay: "2026-12-21",
    startsAt: null,
    endsAt: null,
    dueDay: null,
    dueAt: null,
    remindAt: null,
    tz: "Asia/Shanghai",
    status: "open",
    completedAt: null,
    manualDefers: 0,
    seriesId: null,
    occurrenceKey: null,
    localOnly: false,
    searchable: true,
    version: 1,
    createdAt: 1_795_000_000_000,
    updatedAt: 1_795_000_000_000,
    deletedAt: null,
    ...overrides,
  };
}

export function makeTodayItem(item: Item, overrides: Partial<TodayItem> = {}): TodayItem {
  return {
    item,
    isCarryover: false,
    originalPlanDay: item.originalDay,
    overdueDays: 0,
    ...overrides,
  };
}

export function makeTodayView(overrides: Partial<TodayView> = {}): TodayView {
  return {
    today: "2026-12-21",
    nowMs: 1_795_000_000_000,
    tz: "Asia/Shanghai",
    rolloverHour: 4,
    carryOverEnabled: true,
    isAfterRollover: true,
    events: [],
    planned: [],
    dueToday: [],
    prep: [],
    pastIncomplete: [],
    completedToday: [],
    ...overrides,
  };
}

export function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "att-1",
    noteId: "note-1",
    draftId: null,
    relPath: "2026/12/shot.png",
    digest: "a".repeat(64),
    ocrStatus: "done",
    ocrRaw: "周五 16:00 前请老王确认报价单",
    ocrEdited: null,
    linesJson: JSON.stringify([
      { text: "周五 16:00 前请老王确认报价单", score: 0.98, box: [[10, 10], [300, 10], [300, 40], [10, 40]] },
    ]),
    modelVersion: "pp-ocrv6-tiny",
    version: 1,
    createdAt: 1_795_000_000_000,
    deletedAt: null,
    ...overrides,
  };
}

export function makeDraft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: "draft-1",
    ownerKey: "quick-bar",
    body: "",
    contextJson: "{}",
    localOnly: false,
    version: 1,
    updatedAt: 1_795_000_000_000,
    ...overrides,
  };
}

export function makeParseResult(overrides: Partial<ParseResult> = {}): ParseResult {
  return {
    input: "",
    normalizedText: "",
    hasExplicitDate: false,
    hasExplicitTime: false,
    candidates: [],
    ...overrides,
  };
}

export function makeSearchResponse(overrides: Partial<SearchResponse> = {}): SearchResponse {
  return {
    query: "老王",
    normalizedTerms: ["老王"],
    hits: [],
    elapsedMs: 3,
    mode: "lexical",
    ...overrides,
  };
}

export function makeMemoryStatus(overrides: Partial<MemoryStatus> = {}): MemoryStatus {
  return {
    installed: false,
    enabled: false,
    modelId: "bge-small-zh-v1.5-int8",
    modelName: "BGE-small-zh-v1.5 INT8",
    dim: 512,
    packDir: "D:\\StellaJot\\data\\memory-pack\\bge-small-zh-v1.5",
    packBytes: 0,
    packSource: null,
    installedAt: null,
    indexed: 0,
    total: 0,
    pending: 0,
    indexing: false,
    loaded: false,
    state: "unavailable",
    lastError: null,
    ocrBusy: false,
    recommendEnabled: true,
    inputHintEnabled: false,
    ...overrides,
  };
}

export function makeOcrHealth(overrides: Partial<OcrHealth> = {}): OcrHealth {
  return {
    protocolVersion: 1,
    engine: "RapidOcrNet",
    engineVersion: "4.2.0",
    modelSet: "PP-OCRv6Tiny",
    modelVersion: "pp-ocrv6-tiny",
    loaded: true,
    modelsOk: true,
    modelStatus: "ok",
    modelErrors: [],
    idleTimeoutSec: 90,
    elapsedMs: 12,
    ...overrides,
  };
}

export function makeSettingsMap(map: Record<string, unknown>): SettingEntry[] {
  return Object.entries(map).map(([key, value]) => ({
    key,
    valueJson: JSON.stringify(value),
  }));
}

export const defaultSettings: SettingEntry[] = makeSettingsMap({
  "ocr.auto_enabled": true,
  "ocr.model_set": "PP-OCRv6Tiny",
  "ocr.model_version": "pp-ocrv6-tiny",
  "schedule.rollover_hour": 4,
  "schedule.carry_over_enabled": true,
  "schedule.prep_enabled": false,
  "window.appearance": "system",
  "window.reduce_motion": "system",
  "data.trash_retention_days": 30,
  "data.backup_keep": 7,
  "capture.hide_windows": true,
  "app.language": "zh-CN",
});
