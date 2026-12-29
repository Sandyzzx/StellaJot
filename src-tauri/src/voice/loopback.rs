//! v0.5.1：Windows WASAPI Loopback（系统声音内录）与麦克风双路实时混音。
//!
//! - 纯 `windows-sys` COM vtable 实现，零新增外部依赖；
//! - 自动读取系统默认播放设备（`eRender` + `eConsole`）的原生 MixFormat（支持 32-bit IEEE Float /
//!   16/24/32-bit PCM / `WAVE_FORMAT_EXTENSIBLE`），实时下混为单声道并状态化线性重采样至 16 kHz / 16-bit PCM；
//! - 支持三种录音来源：
//!   - `mic`：仅系统默认麦克风；
//!   - `mic_and_system`：麦克风 + 系统声音实时混音（适合戴耳机开会录制双方发言）；
//!   - `system`：仅系统声音内录（不打开麦克风，适合网课/视频/播客转写）。

use crate::error::{ApiError, Result};

/// 录音来源选项（对应设置键 `voice.input_source`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VoiceInputSource {
    /// 仅录制系统默认麦克风。
    #[default]
    Mic,
    /// 同时录制默认麦克风与系统播放声音（WASAPI Loopback）并实时混音。
    MicAndSystem,
    /// 仅录制系统播放声音（WASAPI Loopback，不占用麦克风）。
    System,
}

impl VoiceInputSource {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "mic_and_system" | "both" | "meeting" => Self::MicAndSystem,
            "system" | "system_only" | "loopback" => Self::System,
            _ => Self::Mic,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mic => "mic",
            Self::MicAndSystem => "mic_and_system",
            Self::System => "system",
        }
    }
}

/// 将交错多声道原始字节流解码并下混为单声道 `f32`（`[-1.0, 1.0]`）。
pub fn decode_interleaved_to_mono_f32(
    raw: &[u8],
    frames: usize,
    channels: usize,
    bits_per_sample: u16,
    is_float: bool,
) -> Vec<f32> {
    if frames == 0 || channels == 0 {
        return Vec::new();
    }
    let bytes_per_sample = (bits_per_sample / 8) as usize;
    if bytes_per_sample == 0 {
        return Vec::new();
    }
    let frame_stride = bytes_per_sample.saturating_mul(channels);
    if frame_stride == 0 {
        return Vec::new();
    }
    let actual_frames = frames.min(raw.len() / frame_stride);
    let mut out = Vec::with_capacity(actual_frames);
    let inv_ch = 1.0f32 / (channels as f32);

    for f in 0..actual_frames {
        let base = f * frame_stride;
        let mut sum = 0.0f32;
        for ch in 0..channels {
            let off = base + ch * bytes_per_sample;
            let sample = match (is_float, bits_per_sample) {
                (true, 32) => {
                    let v = f32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]);
                    if v.is_finite() { v } else { 0.0 }
                }
                (false, 16) => {
                    let v = i16::from_le_bytes([raw[off], raw[off + 1]]);
                    f32::from(v) / 32768.0
                }
                (false, 24) => {
                    let b0 = raw[off] as i32;
                    let b1 = (raw[off + 1] as i32) << 8;
                    let b2 = (raw[off + 2] as i8 as i32) << 16;
                    let v = b0 | b1 | b2;
                    (v as f32) / 8_388_608.0
                }
                (false, 32) => {
                    let v = i32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]);
                    (v as f32) / 2_147_483_648.0
                }
                _ => 0.0,
            };
            sum += sample;
        }
        out.push((sum * inv_ch).clamp(-1.0, 1.0));
    }
    out
}

/// 跨包状态保持的线性重采样器（任意 `src_rate` → 目标 `dst_rate` 单声道 16-bit PCM）。
pub struct LinearResampler {
    src_rate: u32,
    dst_rate: u32,
    pos: f64,
    prev: f32,
    has_prev: bool,
}

impl LinearResampler {
    pub fn new(src_rate: u32, dst_rate: u32) -> Self {
        Self {
            src_rate: src_rate.max(1),
            dst_rate: dst_rate.max(1),
            pos: 0.0,
            prev: 0.0,
            has_prev: false,
        }
    }

    pub fn process(&mut self, input: &[f32], out: &mut Vec<i16>) {
        if input.is_empty() {
            return;
        }
        if self.src_rate == self.dst_rate {
            out.reserve(input.len());
            for &s in input {
                out.push(f32_to_pcm16(s));
            }
            self.prev = *input.last().unwrap_or(&0.0);
            self.has_prev = true;
            return;
        }
        if !self.has_prev {
            self.prev = input[0];
            self.has_prev = true;
            self.pos = 0.0;
        }
        let step = f64::from(self.src_rate) / f64::from(self.dst_rate);
        let len = input.len();
        let limit = (len as f64) - 1.0;

        while self.pos < limit {
            let val = if self.pos < 0.0 {
                let frac = (self.pos + 1.0) as f32;
                self.prev + (input[0] - self.prev) * frac
            } else {
                let idx = self.pos.floor() as usize;
                let frac = (self.pos - idx as f64) as f32;
                let s0 = input[idx];
                let s1 = input[idx + 1];
                s0 + (s1 - s0) * frac
            };
            out.push(f32_to_pcm16(val));
            self.pos += step;
        }
        self.prev = input[len - 1];
        self.pos -= len as f64;
    }
}

#[inline]
fn f32_to_pcm16(v: f32) -> i16 {
    let clamped = if v.is_finite() { v.clamp(-1.0, 1.0) } else { 0.0 };
    (clamped * 32767.0).round().clamp(f32::from(i16::MIN), f32::from(i16::MAX)) as i16
}

/// 将系统回环 PCM16 样本原地混入麦克风缓冲区（防溢出饱和限幅）。
pub fn mix_pcm16_in_place(mic: &mut [i16], sys: &[i16]) {
    let n = mic.len().min(sys.len());
    for i in 0..n {
        let sum = i32::from(mic[i]) + i32::from(sys[i]);
        mic[i] = sum.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16;
    }
}

/// 将 `i16` 切片转为小端字节流写入缓冲区。
pub fn pcm16_to_le_bytes(samples: &[i16], buf: &mut Vec<u8>) {
    buf.clear();
    buf.reserve(samples.len() * 2);
    for &s in samples {
        buf.extend_from_slice(&s.to_le_bytes());
    }
}

/// 将小端 PCM16 字节流原地解码为 `i16` 样本。
pub fn le_bytes_to_pcm16(raw: &[u8], out: &mut Vec<i16>) {
    out.clear();
    let count = raw.len() / 2;
    out.reserve(count);
    for chunk in raw.chunks_exact(2) {
        out.push(i16::from_le_bytes([chunk[0], chunk[1]]));
    }
}

// =========================================================================
// Windows WASAPI Loopback 原生 COM 封装（零外部 crate 依赖）
// =========================================================================

#[cfg(windows)]
mod win_wasapi {
    use super::*;
    use std::ffi::c_void;
    use std::ptr;
    use windows_sys::core::{GUID, HRESULT};
    use windows_sys::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows_sys::Win32::Media::Audio::{
        eConsole, eRender, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK, EDataFlow, ERole, MMDeviceEnumerator, WAVEFORMATEX,
        WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM,
    };
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    const WAVE_FORMAT_IEEE_FLOAT: u16 = 0x0003;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

    // 核对自 Windows SDK 10.0.26100.0 mmdeviceapi.h & Audioclient.h
    const IID_IMMDEVICE_ENUMERATOR: GUID =
        GUID::from_u128(0xA95664D2_9614_4F35_A746_DE8DB63617E6);
    const IID_IAUDIO_CLIENT: GUID = GUID::from_u128(0x1CB9AD4C_DBFA_4C32_B178_C2F568A703B2);
    const IID_IAUDIO_CAPTURE_CLIENT: GUID =
        GUID::from_u128(0xC8ADBD64_E71E_48A0_A4DE_185C395CD317);

    const KSDATAFORMAT_SUBTYPE_PCM: GUID =
        GUID::from_u128(0x00000001_0000_0010_8000_00AA00389B71);
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
        GUID::from_u128(0x00000003_0000_0010_8000_00AA00389B71);

    #[repr(C)]
    struct IUnknownVtbl {
        query_interface:
            unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    #[repr(C)]
    struct IMMDeviceEnumeratorVtbl {
        base: IUnknownVtbl,
        enum_audio_endpoints: *const c_void,
        get_default_audio_endpoint: unsafe extern "system" fn(
            *mut IMMDeviceEnumerator,
            EDataFlow,
            ERole,
            *mut *mut IMMDevice,
        ) -> HRESULT,
    }

    #[repr(C)]
    struct IMMDeviceEnumerator {
        lp_vtbl: *const IMMDeviceEnumeratorVtbl,
    }

    #[repr(C)]
    struct IMMDeviceVtbl {
        base: IUnknownVtbl,
        activate: unsafe extern "system" fn(
            *mut IMMDevice,
            *const GUID,
            u32,
            *mut c_void,
            *mut *mut c_void,
        ) -> HRESULT,
    }

    #[repr(C)]
    struct IMMDevice {
        lp_vtbl: *const IMMDeviceVtbl,
    }

    #[repr(C)]
    struct IAudioClientVtbl {
        base: IUnknownVtbl,
        initialize: unsafe extern "system" fn(
            *mut IAudioClient,
            i32,
            u32,
            i64,
            i64,
            *const WAVEFORMATEX,
            *const GUID,
        ) -> HRESULT,
        get_buffer_size: *const c_void,
        get_stream_latency: *const c_void,
        get_current_padding: *const c_void,
        is_format_supported: *const c_void,
        get_mix_format:
            unsafe extern "system" fn(*mut IAudioClient, *mut *mut WAVEFORMATEX) -> HRESULT,
        get_device_period: *const c_void,
        start: unsafe extern "system" fn(*mut IAudioClient) -> HRESULT,
        stop: unsafe extern "system" fn(*mut IAudioClient) -> HRESULT,
        reset: unsafe extern "system" fn(*mut IAudioClient) -> HRESULT,
        set_event_handle: *const c_void,
        get_service: unsafe extern "system" fn(
            *mut IAudioClient,
            *const GUID,
            *mut *mut c_void,
        ) -> HRESULT,
    }

    #[repr(C)]
    struct IAudioClient {
        lp_vtbl: *const IAudioClientVtbl,
    }

    #[repr(C)]
    struct IAudioCaptureClientVtbl {
        base: IUnknownVtbl,
        get_buffer: unsafe extern "system" fn(
            *mut IAudioCaptureClient,
            *mut *mut u8,
            *mut u32,
            *mut u32,
            *mut u64,
            *mut u64,
        ) -> HRESULT,
        release_buffer: unsafe extern "system" fn(*mut IAudioCaptureClient, u32) -> HRESULT,
        get_next_packet_size:
            unsafe extern "system" fn(*mut IAudioCaptureClient, *mut u32) -> HRESULT,
    }

    #[repr(C)]
    struct IAudioCaptureClient {
        lp_vtbl: *const IAudioCaptureClientVtbl,
    }

    struct ComGuard {
        should_uninit: bool,
    }

    impl ComGuard {
        fn init_mta() -> Result<Self> {
            let hr = unsafe { CoInitializeEx(ptr::null(), COINIT_MULTITHREADED as u32) };
            if hr >= 0 {
                Ok(Self { should_uninit: true })
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self {
                    should_uninit: false,
                })
            } else {
                Err(ApiError::internal(format!(
                    "初始化 Windows COM 音频环境失败（HRESULT=0x{:08X}）",
                    hr as u32
                )))
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct ComPtr<T> {
        ptr: *mut T,
    }

    impl<T> ComPtr<T> {
        fn new(ptr: *mut T) -> Option<Self> {
            if ptr.is_null() {
                None
            } else {
                Some(Self { ptr })
            }
        }

        fn as_ptr(&self) -> *mut T {
            self.ptr
        }
    }

    impl<T> Drop for ComPtr<T> {
        fn drop(&mut self) {
            if !self.ptr.is_null() {
                unsafe {
                    let vtbl = *(self.ptr as *const *const IUnknownVtbl);
                    ((*vtbl).release)(self.ptr as *mut c_void);
                }
            }
        }
    }

    struct CoTaskMemGuard(*mut WAVEFORMATEX);

    impl Drop for CoTaskMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(self.0 as *const c_void) };
            }
        }
    }

    fn guid_eq(a: &GUID, b: &GUID) -> bool {
        a.data1 == b.data1 && a.data2 == b.data2 && a.data3 == b.data3 && a.data4 == b.data4
    }

    unsafe fn inspect_wave_format(wfx: *const WAVEFORMATEX) -> Result<(u32, usize, u16, bool)> {
        if wfx.is_null() {
            return Err(ApiError::validation("系统播放设备未返回有效音频格式"));
        }
        let base = ptr::read_unaligned(wfx);
        let sample_rate = base.nSamplesPerSec;
        let channels = base.nChannels as usize;
        let bits = base.wBitsPerSample;
        if sample_rate == 0 || channels == 0 {
            return Err(ApiError::validation("系统播放设备音频参数无效"));
        }
        let format_tag = base.wFormatTag;
        let cb_size = base.cbSize;
        let is_float = match format_tag {
            x if x == WAVE_FORMAT_PCM as u16 => false,
            WAVE_FORMAT_IEEE_FLOAT => true,
            WAVE_FORMAT_EXTENSIBLE => {
                if cb_size < 22 {
                    return Err(ApiError::validation("不支持的系统音频扩展格式"));
                }
                let ext = ptr::read_unaligned(wfx as *const WAVEFORMATEXTENSIBLE);
                let sub = ext.SubFormat;
                if guid_eq(&sub, &KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) {
                    true
                } else if guid_eq(&sub, &KSDATAFORMAT_SUBTYPE_PCM) {
                    false
                } else {
                    return Err(ApiError::validation(
                        "当前默认播放设备使用了非 PCM/浮点混音格式，暂不支持内录",
                    ));
                }
            }
            _ => {
                return Err(ApiError::validation(
                    "当前默认播放设备音频格式不受支持，暂无法内录系统声音",
                ));
            }
        };
        if (is_float && bits != 32) || (!is_float && !matches!(bits, 16 | 24 | 32)) {
            return Err(ApiError::validation(format!(
                "不支持的系统播放设备采样位深（{bits}-bit）"
            )));
        }
        Ok((sample_rate, channels, bits, is_float))
    }

    /// Windows WASAPI Loopback 实时系统声音采集器。
    pub struct WasapiLoopbackCapture {
        // 字段声明顺序决定 Drop 顺序：先停流释放 capture/client，最后再释放 COM 环境。
        capture: ComPtr<IAudioCaptureClient>,
        client: ComPtr<IAudioClient>,
        _com: ComGuard,
        channels: usize,
        bits_per_sample: u16,
        is_float: bool,
        resampler: LinearResampler,
        started: bool,
    }

    impl WasapiLoopbackCapture {
        pub fn open(target_sample_rate: u32) -> Result<Self> {
            let com = ComGuard::init_mta()?;

            let mut enumerator_raw: *mut c_void = ptr::null_mut();
            let hr = unsafe {
                CoCreateInstance(
                    &MMDeviceEnumerator,
                    ptr::null_mut(),
                    CLSCTX_ALL,
                    &IID_IMMDEVICE_ENUMERATOR,
                    &mut enumerator_raw,
                )
            };
            if hr < 0 {
                return Err(ApiError::validation(format!(
                    "无法创建 Windows 音频设备枚举器（0x{:08X}）",
                    hr as u32
                )));
            }
            let enumerator = ComPtr::new(enumerator_raw as *mut IMMDeviceEnumerator)
                .ok_or_else(|| ApiError::internal("音频设备枚举器指针为空"))?;

            let mut device_raw: *mut IMMDevice = ptr::null_mut();
            let hr = unsafe {
                ((*(*enumerator.as_ptr()).lp_vtbl).get_default_audio_endpoint)(
                    enumerator.as_ptr(),
                    eRender,
                    eConsole,
                    &mut device_raw,
                )
            };
            if hr < 0 {
                return Err(ApiError::validation(
                    "未检测到可用的系统默认播放设备（扬声器/耳机），无法内录系统声音",
                ));
            }
            let device = ComPtr::new(device_raw)
                .ok_or_else(|| ApiError::validation("默认播放设备不可用"))?;

            let mut client_raw: *mut c_void = ptr::null_mut();
            let hr = unsafe {
                ((*(*device.as_ptr()).lp_vtbl).activate)(
                    device.as_ptr(),
                    &IID_IAUDIO_CLIENT,
                    CLSCTX_ALL,
                    ptr::null_mut(),
                    &mut client_raw,
                )
            };
            if hr < 0 {
                return Err(ApiError::validation(format!(
                    "无法激活默认播放设备进行系统声音内录（0x{:08X}）",
                    hr as u32
                )));
            }
            let client = ComPtr::new(client_raw as *mut IAudioClient)
                .ok_or_else(|| ApiError::internal("音频客户端指针为空"))?;

            let mut mix_fmt_raw: *mut WAVEFORMATEX = ptr::null_mut();
            let hr = unsafe {
                ((*(*client.as_ptr()).lp_vtbl).get_mix_format)(client.as_ptr(), &mut mix_fmt_raw)
            };
            if hr < 0 || mix_fmt_raw.is_null() {
                return Err(ApiError::validation(
                    "无法读取系统默认播放设备的混音格式",
                ));
            }
            let _mix_guard = CoTaskMemGuard(mix_fmt_raw);
            let (sample_rate, channels, bits_per_sample, is_float) =
                unsafe { inspect_wave_format(mix_fmt_raw)? };

            // 100 ms 缓冲（1_000_000 × 100ns），共享模式 + 回环标志。
            let hr = unsafe {
                ((*(*client.as_ptr()).lp_vtbl).initialize)(
                    client.as_ptr(),
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK,
                    1_000_000,
                    0,
                    mix_fmt_raw,
                    ptr::null(),
                )
            };
            if hr < 0 {
                return Err(ApiError::validation(format!(
                    "初始化系统声音回环采集失败（0x{:08X}），请确认播放设备未被其他程序独占",
                    hr as u32
                )));
            }

            let mut capture_raw: *mut c_void = ptr::null_mut();
            let hr = unsafe {
                ((*(*client.as_ptr()).lp_vtbl).get_service)(
                    client.as_ptr(),
                    &IID_IAUDIO_CAPTURE_CLIENT,
                    &mut capture_raw,
                )
            };
            if hr < 0 {
                return Err(ApiError::validation(format!(
                    "获取 WASAPI 采集服务失败（0x{:08X}）",
                    hr as u32
                )));
            }
            let capture = ComPtr::new(capture_raw as *mut IAudioCaptureClient)
                .ok_or_else(|| ApiError::internal("音频采集客户端指针为空"))?;

            let hr = unsafe { ((*(*client.as_ptr()).lp_vtbl).start)(client.as_ptr()) };
            if hr < 0 {
                return Err(ApiError::validation(format!(
                    "启动系统声音内录失败（0x{:08X}）",
                    hr as u32
                )));
            }

            Ok(Self {
                capture,
                client,
                _com: com,
                channels,
                bits_per_sample,
                is_float,
                resampler: LinearResampler::new(sample_rate, target_sample_rate),
                started: true,
            })
        }

        /// 读取所有已就绪的系统回环音频包并转为目标采样率单声道 PCM16。
        /// `discard = true` 时（暂停状态）仅排空驱动缓冲而不输出样本。
        /// 返回本次从 WASAPI 读取到的原始帧总数（0 表示当前系统处于静默无数据包状态）。
        pub fn drain_16k_mono(&mut self, out: &mut Vec<i16>, discard: bool) -> Result<usize> {
            let mut total_src_frames = 0usize;
            loop {
                let mut packet_frames: u32 = 0;
                let hr = unsafe {
                    ((*(*self.capture.as_ptr()).lp_vtbl).get_next_packet_size)(
                        self.capture.as_ptr(),
                        &mut packet_frames,
                    )
                };
                if hr < 0 {
                    return Err(ApiError::internal(format!(
                        "读取系统声音数据包失败（0x{:08X}）",
                        hr as u32
                    )));
                }
                if packet_frames == 0 {
                    break;
                }

                let mut data_ptr: *mut u8 = ptr::null_mut();
                let mut num_frames: u32 = 0;
                let mut flags: u32 = 0;
                let mut dev_pos: u64 = 0;
                let mut qpc_pos: u64 = 0;
                let hr = unsafe {
                    ((*(*self.capture.as_ptr()).lp_vtbl).get_buffer)(
                        self.capture.as_ptr(),
                        &mut data_ptr,
                        &mut num_frames,
                        &mut flags,
                        &mut dev_pos,
                        &mut qpc_pos,
                    )
                };
                if hr < 0 {
                    return Err(ApiError::internal(format!(
                        "提取系统声音缓冲失败（0x{:08X}）",
                        hr as u32
                    )));
                }

                let frames = num_frames as usize;
                total_src_frames = total_src_frames.saturating_add(frames);

                if !discard && frames > 0 {
                    let is_silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT as u32)) != 0
                        || data_ptr.is_null();
                    let mono_f32 = if is_silent {
                        vec![0.0f32; frames]
                    } else {
                        let byte_len = frames
                            .saturating_mul(self.channels)
                            .saturating_mul((self.bits_per_sample / 8) as usize);
                        let raw = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
                        decode_interleaved_to_mono_f32(
                            raw,
                            frames,
                            self.channels,
                            self.bits_per_sample,
                            self.is_float,
                        )
                    };
                    self.resampler.process(&mono_f32, out);
                }

                let _ = unsafe {
                    ((*(*self.capture.as_ptr()).lp_vtbl).release_buffer)(
                        self.capture.as_ptr(),
                        num_frames,
                    )
                };
            }
            Ok(total_src_frames)
        }
    }

    impl Drop for WasapiLoopbackCapture {
        fn drop(&mut self) {
            if self.started {
                let _ = unsafe { ((*(*self.client.as_ptr()).lp_vtbl).stop)(self.client.as_ptr()) };
                self.started = false;
            }
        }
    }
}

#[cfg(windows)]
pub use win_wasapi::WasapiLoopbackCapture;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_input_source_parse_and_roundtrip() {
        assert_eq!(VoiceInputSource::parse("mic"), VoiceInputSource::Mic);
        assert_eq!(VoiceInputSource::parse(""), VoiceInputSource::Mic);
        assert_eq!(
            VoiceInputSource::parse("mic_and_system"),
            VoiceInputSource::MicAndSystem
        );
        assert_eq!(
            VoiceInputSource::parse("meeting"),
            VoiceInputSource::MicAndSystem
        );
        assert_eq!(VoiceInputSource::parse("system"), VoiceInputSource::System);
        assert_eq!(
            VoiceInputSource::parse("system_only"),
            VoiceInputSource::System
        );
        assert_eq!(VoiceInputSource::Mic.as_str(), "mic");
        assert_eq!(VoiceInputSource::MicAndSystem.as_str(), "mic_and_system");
        assert_eq!(VoiceInputSource::System.as_str(), "system");
    }

    #[test]
    fn decode_stereo_float32_and_pcm16_downmixes_accurately() {
        // 2 帧立体声 float32：帧0 = (0.5, -0.5) -> 0.0；帧1 = (0.8, 0.4) -> 0.6
        let mut raw_f32 = Vec::new();
        for s in [0.5f32, -0.5, 0.8, 0.4] {
            raw_f32.extend_from_slice(&s.to_le_bytes());
        }
        let mono = decode_interleaved_to_mono_f32(&raw_f32, 2, 2, 32, true);
        assert_eq!(mono.len(), 2);
        assert!(mono[0].abs() < 1e-5);
        assert!((mono[1] - 0.6).abs() < 1e-5);

        // 2 帧立体声 pcm16：帧0 = (16384, 16384) -> 0.5；帧1 = (-32768, 0) -> -0.5
        let mut raw_i16 = Vec::new();
        for s in [16384i16, 16384, -32768, 0] {
            raw_i16.extend_from_slice(&s.to_le_bytes());
        }
        let mono16 = decode_interleaved_to_mono_f32(&raw_i16, 2, 2, 16, false);
        assert_eq!(mono16.len(), 2);
        assert!((mono16[0] - 0.5).abs() < 1e-3);
        assert!((mono16[1] + 0.5).abs() < 1e-3);
    }

    #[test]
    fn linear_resampler_48k_and_44k1_to_16k_preserves_continuity_across_chunks() {
        // 48 kHz -> 16 kHz（精确 3:1）：1 秒 = 48000 样本 -> 约 16000 样本
        let mut rs = LinearResampler::new(48_000, 16_000);
        let mut out = Vec::new();
        for _ in 0..100 {
            let chunk = vec![0.25f32; 480];
            rs.process(&chunk, &mut out);
        }
        assert!((out.len() as isize - 16_000).abs() <= 2);
        for &s in &out {
            assert!((s - 8192).abs() <= 2);
        }

        // 44.1 kHz -> 16 kHz 非整数倍分块重采样，验证总时长无漂移
        let mut rs2 = LinearResampler::new(44_100, 16_000);
        let mut out2 = Vec::new();
        for _ in 0..100 {
            let chunk = vec![0.5f32; 441];
            rs2.process(&chunk, &mut out2);
        }
        assert!((out2.len() as isize - 16_000).abs() <= 2);
    }

    #[test]
    fn mix_pcm16_in_place_adds_and_saturates_without_wraparound() {
        let mut mic = vec![10_000i16, 30_000, -30_000, 1234];
        let sys = vec![5_000i16, 20_000, -20_000];
        mix_pcm16_in_place(&mut mic, &sys);
        assert_eq!(mic, vec![15_000, i16::MAX, i16::MIN, 1234]);
    }
}
