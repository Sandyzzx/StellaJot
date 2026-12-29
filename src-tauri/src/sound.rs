//! 提醒短音效（约 0.4 秒柔和双音）。
//!
//! 使用系统 `PlaySoundW` 播放内存中的 PCM WAV：遵守系统静音与输出设备音量，
//! 绝不修改系统音量；无音频设备或播放失败时静默返回 false，界面照常显示。

#[cfg(windows)]
fn encode_pcm_wav(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for sample in samples {
        wav.extend_from_slice(&sample.to_le_bytes());
    }
    wav
}

/// 柔润钟琴单音：极短余弦起音 + 自然指数衰减 + 温和泛音（避免生硬电子正弦蜂鸣）。
#[cfg(windows)]
fn bell_voice(dt: f32, freq: f32, attack_sec: f32, decay_rate: f32, gain: f32) -> f32 {
    if dt < 0.0 {
        return 0.0;
    }
    let attack = if dt < attack_sec {
        0.5 - 0.5 * (std::f32::consts::PI * dt / attack_sec).cos()
    } else {
        1.0
    };
    let tau = std::f32::consts::TAU;
    let fundamental = (tau * freq * dt).sin() * (-dt * decay_rate).exp();
    let harmonic2 = 0.16 * (tau * freq * 2.0 * dt).sin() * (-dt * (decay_rate * 2.2)).exp();
    let harmonic3 = 0.04 * (tau * freq * 3.0 * dt).sin() * (-dt * (decay_rate * 3.8)).exp();
    gain * attack * (fundamental + harmonic2 + harmonic3)
}

/// 约 0.42 秒柔和木琴/钟琴上行五度双音（D5 → A5 交叠余韵），温暖克制不刺耳。
#[cfg(windows)]
fn build_chime_wav() -> Vec<u8> {
    const SAMPLE_RATE: u32 = 44_100;
    const TOTAL_SEC: f32 = 0.42;
    let total_samples = (SAMPLE_RATE as f32 * TOTAL_SEC).round() as usize;
    let tail_fade_samples = (SAMPLE_RATE as f32 * 0.025).round() as usize;
    let mut samples: Vec<i16> = Vec::with_capacity(total_samples);
    for index in 0..total_samples {
        let t = index as f32 / SAMPLE_RATE as f32;
        // D5 (587.33 Hz) 与 A5 (880.00 Hz) 轻柔交叠，呈现自然余韵
        let note1 = bell_voice(t, 587.33, 0.007, 10.5, 0.14);
        let note2 = bell_voice(t - 0.125, 880.00, 0.007, 9.2, 0.13);
        let tail = if index + tail_fade_samples > total_samples {
            (total_samples - index) as f32 / tail_fade_samples as f32
        } else {
            1.0
        };
        let mixed = ((note1 + note2) * tail).clamp(-0.95, 0.95);
        samples.push((mixed * i16::MAX as f32).round() as i16);
    }
    encode_pcm_wav(&samples, SAMPLE_RATE)
}

/// 内置八音盒完成音效（16-bit PCM WAV，遵守系统静音与音量，不修改系统音量）。
#[cfg(windows)]
const COMPLETION_CHIME_WAV: &[u8] = include_bytes!("../assets/completion-chime.wav");

/// 返回内置完成音效 PCM WAV 字节流。
#[cfg(windows)]
pub fn build_completion_wav() -> Vec<u8> {
    COMPLETION_CHIME_WAV.to_vec()
}

/// 播放完成音效；失败静默返回 false，连续操作由前端合并后调用一次。
#[cfg(windows)]
pub fn play_completion_sound() -> bool {
    use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
    let played = unsafe {
        PlaySoundW(
            COMPLETION_CHIME_WAV.as_ptr() as *const u16,
            std::ptr::null_mut(),
            SND_MEMORY | SND_ASYNC | SND_NODEFAULT,
        )
    };
    played != 0
}

#[cfg(not(windows))]
pub fn play_completion_sound() -> bool {
    false
}

/// 播放一次柔和双音（约 0.4 秒）；无设备/失败返回 false，不循环、不改系统音量。
#[cfg(windows)]
pub fn play_reminder_chime() -> bool {
    use std::sync::OnceLock;
    use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
    static CHIME: OnceLock<Vec<u8>> = OnceLock::new();
    let bytes = CHIME.get_or_init(build_chime_wav);
    let played = unsafe {
        PlaySoundW(
            bytes.as_ptr() as *const u16,
            std::ptr::null_mut(),
            SND_MEMORY | SND_ASYNC | SND_NODEFAULT,
        )
    };
    played != 0
}

#[cfg(not(windows))]
pub fn play_reminder_chime() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn chime_wav_is_valid_short_pcm_and_never_touches_system_volume() {
        let wav = build_chime_wav();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        let data_len = u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]) as usize;
        assert_eq!(data_len + 44, wav.len());
        let samples = data_len / 2;
        let seconds = samples as f32 / 44_100.0;
        assert!((0.38..0.46).contains(&seconds), "应约 0.4 秒，实际 {seconds}");
        // 音效模块只调用 PlaySoundW，不包含任何系统音量写入函数。
        let source = include_str!("sound.rs");
        let forbidden = ["waveOut", "SetVolume"].concat();
        assert!(!source.contains(&forbidden));
    }

    #[cfg(windows)]
    #[test]
    fn completion_wav_is_valid_16bit_pcm_chime_and_never_touches_system_volume() {
        let wav = build_completion_wav();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        let audio_format = u16::from_le_bytes([wav[20], wav[21]]);
        let channels = u16::from_le_bytes([wav[22], wav[23]]) as usize;
        let sample_rate = u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]) as f32;
        let bits_per_sample = u16::from_le_bytes([wav[34], wav[35]]);
        assert_eq!(audio_format, 1, "必须为 PlaySoundW 兼容的 PCM WAV");
        assert_eq!(bits_per_sample, 16, "必须为 16-bit PCM WAV");
        let data_len = u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]) as usize;
        assert_eq!(data_len + 44, wav.len());
        let frames = data_len / (channels * 2);
        let seconds = frames as f32 / sample_rate;
        assert!((1.5..3.5).contains(&seconds), "八音盒完成音效时长异常，实际 {seconds}");
        let source = include_str!("sound.rs");
        let forbidden = ["waveOut", "SetVolume"].concat();
        assert!(!source.contains(&forbidden));
    }
}
