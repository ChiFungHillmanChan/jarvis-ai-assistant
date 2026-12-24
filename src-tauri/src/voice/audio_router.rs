use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;

// Audio routing modes (lock-free via atomic)
const MODE_INACTIVE: u8 = 0;
const MODE_WAKEWORD: u8 = 1;
const MODE_PTT: u8 = 2;

/// Single-producer single-consumer ring buffer for the real-time audio callback.
/// No mutex, no allocation -- writes via atomic write_pos.
pub struct SpscRingBuffer {
    buffer: Box<[f32]>,
    write_pos: AtomicUsize,
    capacity: usize,
}

impl SpscRingBuffer {
    pub fn new(capacity: usize) -> Self {
        SpscRingBuffer {
            buffer: vec![0.0f32; capacity].into_boxed_slice(),
            write_pos: AtomicUsize::new(0),
            capacity,
        }
    }

    /// Write samples into the ring buffer (called from cpal audio callback).
    /// Lock-free: only uses atomic store on write_pos.
    pub fn write(&self, samples: &[f32]) {
        let mut pos = self.write_pos.load(Ordering::Relaxed);
        // Safety: we're the only writer (single-producer).
        // We cast away shared ref to write -- this is safe because:
        // 1. Only one thread (the cpal callback) ever calls write()
        // 2. Readers snapshot data at a consistent write_pos
        let buf = self.buffer.as_ptr() as *mut f32;
        for &s in samples {
            unsafe { *buf.add(pos % self.capacity) = s; }
            pos += 1;
        }
        self.write_pos.store(pos, Ordering::Release);
    }

    /// Read the most recent `count` samples. Called from consumer threads.
    /// Returns fewer samples if the buffer hasn't been filled that much yet.
    pub fn read_last(&self, count: usize) -> Vec<f32> {
        let wp = self.write_pos.load(Ordering::Acquire);
        let available = wp.min(self.capacity);
        let to_read = count.min(available);
        if to_read == 0 {
            return Vec::new();
        }

        let start = if wp >= to_read { wp - to_read } else { 0 };
        let mut result = Vec::with_capacity(to_read);
        for i in start..start + to_read {
            result.push(self.buffer[i % self.capacity]);
        }
        result
    }

    /// Reset write position (e.g., when starting a new PTT session).
    pub fn reset(&self) {
        self.write_pos.store(0, Ordering::Release);
    }

    /// Read all written samples since last reset, up to capacity.
    pub fn read_all(&self) -> Vec<f32> {
        let wp = self.write_pos.load(Ordering::Acquire);
        let count = wp.min(self.capacity);
        let mut result = Vec::with_capacity(count);
        let start = if wp > self.capacity { wp - self.capacity } else { 0 };
        for i in start..start + count {
            result.push(self.buffer[i % self.capacity]);
        }
        result
    }
}

// Safety: SpscRingBuffer uses atomic operations for synchronization.
// The buffer data is only written by one thread (cpal callback) and
// read by another (consumer), with proper Acquire/Release ordering.
unsafe impl Send for SpscRingBuffer {}
unsafe impl Sync for SpscRingBuffer {}

/// Shared audio router: one cpal stream, lock-free callback, mode-based routing.
pub struct AudioRouter {
    stream: Option<cpal::Stream>,
    mode: Arc<AtomicU8>,
    /// Mode capture returns to when nothing is actively recording. Wake word
    /// sets it while its loop runs; otherwise the resting state is inactive so
    /// the device is not held after a push-to-talk press.
    resting_mode: Arc<AtomicU8>,
    /// Set by the cpal error callback. A `Stream` object stays alive after its
    /// device disappears, so this is the only signal that capture has died.
    stream_failed: Arc<AtomicBool>,
    /// Identity of the device the open stream was built on. Nothing else
    /// notices a *change* of default input: the old device stays perfectly
    /// valid, so no error callback fires and capture silently keeps coming from
    /// the built-in microphone after the user's AirPods take over.
    device_id: Option<cpal::DeviceId>,
    /// Ring buffer for wake word detection (fixed 2-second window)
    ring: Arc<SpscRingBuffer>,
    /// Buffer for push-to-talk recording (max 30 seconds)
    ptt_buf: Arc<SpscRingBuffer>,
    /// Actual device sample rate (may differ from 16kHz)
    sample_rate: u32,
    /// RMS mic amplitude for visualization (stored as f32 bits)
    pub mic_amplitude: Arc<AtomicU32>,
}

impl AudioRouter {
    pub fn new() -> Self {
        // Ring buffer: 2 seconds at 48kHz (common native rate) = 96000 samples
        // If device is 16kHz, this holds ~6 seconds -- that's fine, more headroom
        let ring = Arc::new(SpscRingBuffer::new(96_000));
        // PTT buffer: 30 seconds at 48kHz = 1_440_000 samples
        let ptt_buf = Arc::new(SpscRingBuffer::new(1_440_000));

        AudioRouter {
            stream: None,
            mode: Arc::new(AtomicU8::new(MODE_INACTIVE)),
            resting_mode: Arc::new(AtomicU8::new(MODE_INACTIVE)),
            stream_failed: Arc::new(AtomicBool::new(false)),
            device_id: None,
            ring,
            ptt_buf,
            sample_rate: 16000, // will be updated on start()
            mic_amplitude: Arc::new(AtomicU32::new(0)),
        }
    }

    /// Open the cpal input stream using the device's native sample rate.
    /// The stream stays open until `stop()` closes it, so the macOS recording
    /// indicator goes out once nothing wants the microphone.
    pub fn start(&mut self) -> Result<(), String> {
        if self.stream.is_some() {
            if !self.stream_failed.load(Ordering::Relaxed) && !self.default_input_changed() {
                return Ok(()); // already running on the current default device
            }
            // The error callback reported a dead device, or the system's
            // default input moved to another device -- drop it and rebuild.
            self.stream = None;
        }

        let host = cpal::default_host();
        let device = host
            .default_input_device()
            .ok_or("No input device available")?;

        let device_id = device.id().ok();
        let device_name = device.description().map(|d| d.name().to_string()).unwrap_or_default();
        log::info!("AudioRouter: using input device: {}", device_name);

        // Use device's supported config for maximum compatibility
        let supported = device
            .default_input_config()
            .map_err(|e| format!("Failed to get input config: {}", e))?;

        self.sample_rate = supported.sample_rate();
        log::info!("AudioRouter: device sample rate: {} Hz", self.sample_rate);

        let config = cpal::StreamConfig {
            channels: 1,
            sample_rate: self.sample_rate,
            buffer_size: cpal::BufferSize::Default,
        };

        let mode = Arc::clone(&self.mode);
        let ring = Arc::clone(&self.ring);
        let ptt_buf = Arc::clone(&self.ptt_buf);
        let mic_amplitude = Arc::clone(&self.mic_amplitude);
        let stream_failed = Arc::clone(&self.stream_failed);

        // Cleared before the new stream exists so a failure it reports later
        // cannot be overwritten by this reset.
        self.stream_failed.store(false, Ordering::Relaxed);

        let stream = device
            .build_input_stream(
                &config,
                move |data: &[f32], _: &cpal::InputCallbackInfo| {
                    // Lock-free: only atomic load + ring buffer write
                    let m = mode.load(Ordering::Relaxed);
                    match m {
                        MODE_WAKEWORD => ring.write(data),
                        MODE_PTT => ptt_buf.write(data),
                        _ => {} // MODE_INACTIVE: discard
                    }
                    // Compute RMS amplitude for visualization
                    if m != MODE_INACTIVE {
                        let sum: f64 = data.iter().map(|s| (*s as f64).powi(2)).sum();
                        let rms = (sum / data.len().max(1) as f64).sqrt() as f32;
                        mic_amplitude.store(rms.to_bits(), Ordering::Relaxed);
                    }
                },
                move |err| {
                    log::error!("AudioRouter stream error: {}", err);
                    stream_failed.store(true, Ordering::Relaxed);
                },
                None,
            )
            .map_err(|e| format!("Failed to build input stream: {}", e))?;

        stream
            .play()
            .map_err(|e| format!("Failed to start stream: {}", e))?;

        self.stream = Some(stream);
        self.device_id = device_id;
        log::info!("AudioRouter: stream started");
        Ok(())
    }

    /// True when the system's default input is no longer the device the open
    /// stream was built on.
    ///
    /// Deliberately conservative: if the identity of either the recorded device
    /// or the current default cannot be read, this reports no change rather
    /// than tearing down a working stream on a failed property read.
    fn default_input_changed(&self) -> bool {
        let opened_on = match self.device_id.as_ref() {
            Some(id) => id,
            None => return false,
        };
        let current = match cpal::default_host().default_input_device() {
            Some(device) => device,
            // No default input at all: the error callback owns that case.
            None => return false,
        };
        match current.id() {
            Ok(id) => &id != opened_on,
            Err(_) => false,
        }
    }

    /// Set the routing mode (atomic, instant).
    pub fn set_mode(&self, mode: u8) {
        self.mode.store(mode, Ordering::Relaxed);
    }

    /// Start push-to-talk recording. Resets PTT buffer and switches mode.
    pub fn start_ptt(&self) {
        self.ptt_buf.reset();
        self.mode.store(MODE_PTT, Ordering::Relaxed);
    }

    /// Stop push-to-talk. Returns recorded samples (resampled to 16kHz if needed).
    /// Switches mode back to the resting mode -- wake word listening only when
    /// the wake-word service is actually running.
    pub fn stop_ptt(&self) -> Vec<f32> {
        self.mode
            .store(self.resting_mode.load(Ordering::Relaxed), Ordering::Relaxed);
        let raw = self.ptt_buf.read_all();
        self.resample_to_16k(raw)
    }

    /// How long a push-to-talk recording may run: what the PTT buffer holds at
    /// the device's rate (30 seconds at 48 kHz), less a second so the
    /// recording is ended before new sound starts replacing its beginning.
    pub fn ptt_limit(&self) -> std::time::Duration {
        let holds_ms = self.ptt_buf.capacity as u64 * 1000 / u64::from(self.sample_rate.max(1));
        std::time::Duration::from_millis(holds_ms.saturating_sub(1000))
    }

    /// Read the current PTT buffer without stopping the recording session.
    pub fn peek_ptt(&self) -> Vec<f32> {
        let raw = self.ptt_buf.read_all();
        self.resample_to_16k(raw)
    }

    /// Read the last N seconds from the ring buffer (for wake word detection).
    /// Returns samples resampled to 16kHz.
    pub fn read_ring(&self, duration_secs: f32) -> Vec<f32> {
        let sample_count = (duration_secs * self.sample_rate as f32) as usize;
        let raw = self.ring.read_last(sample_count);
        self.resample_to_16k(raw)
    }

    /// Mute capture (set mode to inactive). Used during TTS to prevent feedback.
    pub fn mute(&self) {
        self.mode.store(MODE_INACTIVE, Ordering::Relaxed);
    }

    /// Unmute capture (set mode back to the resting mode).
    pub fn unmute(&self) {
        self.mode
            .store(self.resting_mode.load(Ordering::Relaxed), Ordering::Relaxed);
    }

    /// Record whether the wake-word service wants the microphone at rest.
    /// Everything that ends a capture session falls back to this.
    pub fn set_wake_word_resting(&self, active: bool) {
        self.resting_mode.store(
            if active { MODE_WAKEWORD } else { MODE_INACTIVE },
            Ordering::Relaxed,
        );
    }

    /// Stop routing audio into either wake-word or push-to-talk buffers.
    pub fn deactivate(&self) {
        self.mode.store(MODE_INACTIVE, Ordering::Relaxed);
    }

    /// Close the input stream and release the device. Without this the macOS
    /// orange microphone indicator stays lit for the rest of the session after
    /// a single push-to-talk press.
    pub fn stop(&mut self) {
        self.mode.store(MODE_INACTIVE, Ordering::Relaxed);
        self.stream = None;
        self.device_id = None;
        self.stream_failed.store(false, Ordering::Relaxed);
    }

    /// Return capture to its resting state after a session. When nothing wants
    /// the microphone the stream is closed rather than left open and idle.
    pub fn rest(&mut self) {
        if self.resting_mode.load(Ordering::Relaxed) == MODE_INACTIVE {
            self.stop();
        } else {
            self.unmute();
        }
    }

    /// Check if the stream is alive and still on the right device.
    ///
    /// A `cpal::Stream` outlives its device, so the error callback's flag is
    /// what reports a device that died. A device that is merely no longer the
    /// default reports nothing at all -- the old one keeps delivering audio --
    /// so capture health also means "opened on the device the system would
    /// choose now". Every caller of this treats false as "reconnect".
    pub fn is_alive(&self) -> bool {
        self.stream.is_some()
            && !self.stream_failed.load(Ordering::Relaxed)
            && !self.default_input_changed()
    }

    /// Reconnect: drop and re-open the cpal stream on the current default
    /// input device.
    pub fn reconnect(&mut self) -> Result<(), String> {
        log::info!("AudioRouter: reconnecting...");
        self.stream = None;
        self.device_id = None;
        self.start()
    }

    /// Get the actual device sample rate.
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Get the current RMS mic amplitude (for visualization).
    pub fn mic_amplitude(&self) -> f32 {
        f32::from_bits(self.mic_amplitude.load(Ordering::Relaxed))
    }

    /// Resample from device rate to 16kHz (what Whisper expects).
    /// If already 16kHz, returns as-is. Uses simple linear interpolation.
    fn resample_to_16k(&self, samples: Vec<f32>) -> Vec<f32> {
        if self.sample_rate == 16000 || samples.is_empty() {
            return samples;
        }

        let ratio = 16000.0 / self.sample_rate as f64;
        let out_len = (samples.len() as f64 * ratio) as usize;
        let mut out = Vec::with_capacity(out_len);

        for i in 0..out_len {
            let src_pos = i as f64 / ratio;
            let idx = src_pos as usize;
            let frac = (src_pos - idx as f64) as f32;

            if idx + 1 < samples.len() {
                out.push(samples[idx] * (1.0 - frac) + samples[idx + 1] * frac);
            } else if idx < samples.len() {
                out.push(samples[idx]);
            }
        }

        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The stream half of is_alive() cannot be unit tested: building a
    // cpal::Stream needs a real input device. Only the mode bookkeeping below
    // is exercised here.

    #[test]
    fn a_router_with_no_stream_reports_no_device_change() {
        // Also what keeps the whole test module off CoreAudio: with no
        // recorded device there is nothing to compare against, so
        // default_input_changed() returns before it queries the host.
        let router = AudioRouter::new();
        assert!(!router.default_input_changed());
        assert!(!router.is_alive());
    }

    #[test]
    fn stop_ptt_rests_inactive_unless_wake_word_is_running() {
        let router = AudioRouter::new();
        router.start_ptt();
        assert_eq!(router.mode.load(Ordering::Relaxed), MODE_PTT);
        router.stop_ptt();
        assert_eq!(
            router.mode.load(Ordering::Relaxed),
            MODE_INACTIVE,
            "push-to-talk must not leave capture routed to the wake-word buffer"
        );

        router.set_wake_word_resting(true);
        router.start_ptt();
        router.stop_ptt();
        assert_eq!(router.mode.load(Ordering::Relaxed), MODE_WAKEWORD);
    }

    /// A recording that runs past what the PTT buffer holds loses its
    /// beginning: `read_all` returns only the newest samples. The limit is
    /// that length at the device's rate, less the second it takes to end the
    /// recording, so everything recorded up to the limit is still there.
    #[test]
    fn a_ptt_recording_is_limited_to_what_its_buffer_holds() {
        let mut router = AudioRouter::new();
        for (rate, seconds) in [(48_000, 29), (96_000, 14), (16_000, 89), (24_000, 59)] {
            router.sample_rate = rate;
            assert_eq!(router.ptt_limit(), std::time::Duration::from_secs(seconds), "{rate} Hz");
        }
        router.sample_rate = 44_100;
        assert_eq!(router.ptt_limit(), std::time::Duration::from_millis(31_653));

        // At the limit the buffer still holds the recording from its first sample.
        router.sample_rate = 48_000;
        router.start_ptt();
        let recorded = router.ptt_limit().as_secs() as usize * 48_000;
        router.ptt_buf.write(&vec![0.25; recorded]);
        router.ptt_buf.write(&[0.5]);
        let kept = router.ptt_buf.read_all();
        assert_eq!(kept.len(), recorded + 1);
        assert_eq!((kept[0], kept[recorded]), (0.25, 0.5), "nothing from the start was replaced");
    }

    #[test]
    fn unmute_follows_the_resting_mode() {
        let router = AudioRouter::new();
        router.mute();
        router.unmute();
        assert_eq!(router.mode.load(Ordering::Relaxed), MODE_INACTIVE);

        router.set_wake_word_resting(true);
        router.mute();
        router.unmute();
        assert_eq!(router.mode.load(Ordering::Relaxed), MODE_WAKEWORD);
    }

    #[test]
    fn rest_deactivates_when_nothing_wants_the_microphone() {
        let mut router = AudioRouter::new();
        router.set_wake_word_resting(true);
        router.rest();
        assert_eq!(router.mode.load(Ordering::Relaxed), MODE_WAKEWORD);

        router.set_wake_word_resting(false);
        router.rest();
        assert_eq!(router.mode.load(Ordering::Relaxed), MODE_INACTIVE);
    }
}
