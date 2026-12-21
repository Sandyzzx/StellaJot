//! 提醒短音效（约 0.4 秒柔和双音）。
//!
//! 使用系统 `PlaySoundW` 播放内存中的 PCM WAV：遵守系统静音与输出设备音量，
//! 绝不修改系统音量；无音频设备或播放失败时静默返回 false，界面照常显示。

#[cfg(windows)]
fn build_chime_wav() -> Vec<u8> {
    const SAMPLE_RATE: u32 = 44_100;
    const AMPLITUDE: f32 = 0.13;
    let tones: [(f32, f32); 2] = [(660.0, 0.18), (880.0, 0.18)];
    let gap_sec = 0.04;
    let total_sec: f32 = tones.iter().map(|(_, d)| *d).sum::<f32>() + gap_sec;
    let total_samples = (SAMPLE_RATE as f32 * total_sec).round() as usize;
    let mut samples: Vec<i16> = Vec::with_capacity(total_samples);
    for (index, (freq, duration)) in tones.iter().enumerate() {
        let count = (SAMPLE_RATE as f32 * duration).round() as usize;
        let fade = (SAMPLE_RATE as f32 * 0.02).round() as usize;
        for sample_index in 0..count {
            let t = sample_index as f32 / SAMPLE_RATE as f32;
            let envelope = if sample_index < fade {
                sample_index as f32 / fade as f32
            } else if sample_index + fade > count {
                (count - sample_index) as f32 / fade as f32
            } else {
                1.0
            };
            let value = (2.0 * std::f32::consts::PI * freq * t).sin() * AMPLITUDE * envelope;
            samples.push((value * i16::MAX as f32).round() as i16);
        }
        if index + 1 < tones.len() {
            let gap = (SAMPLE_RATE as f32 * gap_sec).round() as usize;
            samples.extend(std::iter::repeat(0).take(gap));
        }
    }
    let data_len = (samples.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for sample in samples {
        wav.extend_from_slice(&sample.to_le_bytes());
    }
    wav
}

/// 约 100 ms 的完成轻音：单声柔和短音，幅度低，不循环、不触碰系统音量。
#[cfg(windows)]
pub fn build_completion_wav() -> Vec<u8> {
    const SAMPLE_RATE: u32 = 44_100;
    const AMPLITUDE: f32 = 0.085;
    let duration = 0.1_f32;
    let count = (SAMPLE_RATE as f32 * duration).round() as usize;
    let fade_in = (SAMPLE_RATE as f32 * 0.012).round() as usize;
    let fade_out = (SAMPLE_RATE as f32 * 0.045).round() as usize;
    let mut samples: Vec<i16> = Vec::with_capacity(count);
    for index in 0..count {
        let t = index as f32 / SAMPLE_RATE as f32;
        let envelope = if index < fade_in {
            index as f32 / fade_in as f32
        } else if index + fade_out > count {
            (count - index) as f32 / fade_out as f32
        } else {
            1.0
        };
        let value = (2.0 * std::f32::consts::PI * 987.77 * t).sin() * AMPLITUDE * envelope;
        samples.push((value * i16::MAX as f32).round() as i16);
    }
    let data_len = (samples.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for sample in samples {
        wav.extend_from_slice(&sample.to_le_bytes());
    }
    wav
}

/// 播放约 0.1 秒完成轻音；失败静默返回 false，连续操作由前端合并后调用一次。
#[cfg(windows)]
pub fn play_completion_sound() -> bool {
    use std::sync::OnceLock;
    use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
    static COMPLETION: OnceLock<Vec<u8>> = OnceLock::new();
    let bytes = COMPLETION.get_or_init(build_completion_wav);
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
    fn completion_wav_is_about_100ms_short_pcm_and_never_touches_system_volume() {
        let wav = build_completion_wav();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        let data_len = u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]) as usize;
        assert_eq!(data_len + 44, wav.len());
        let samples = data_len / 2;
        let seconds = samples as f32 / 44_100.0;
        assert!((0.085..0.115).contains(&seconds), "应约 0.1 秒，实际 {seconds}");
        let source = include_str!("sound.rs");
        let forbidden = ["waveOut", "SetVolume"].concat();
        assert!(!source.contains(&forbidden));
    }
}
