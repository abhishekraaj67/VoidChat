
import React, { useState, useRef, useEffect } from 'react';
import { Play, Pause, Flame, Sparkles } from 'lucide-react';
import { formatCallDuration } from '../../utils/format.ts';

interface VoiceNotePlayerProps {
  dataUrl: string;
  durationSec?: number;
  isOwn: boolean;
  isViewOnce?: boolean;
  isViewed?: boolean;
  onViewOnceDestroy?: () => void;
}

// Only one voice note plays at a time across the whole chat.
let activeAudio: HTMLAudioElement | null = null;

export const VoiceNotePlayer: React.FC<VoiceNotePlayerProps> = React.memo(({
  dataUrl,
  durationSec = 0,
  isOwn,
  isViewOnce,
  isViewed,
  onViewOnceDestroy,
}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(durationSec);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [playError, setPlayError] = useState('');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // Latest destroy callback in a ref: parent re-renders pass a new inline
  // identity every time, and an effect dep on it paused playing audio.
  const destroyRef = useRef(onViewOnceDestroy);
  destroyRef.current = onViewOnceDestroy;

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const handleLoadedMetadata = () => {
      if (audio.duration && !isNaN(audio.duration) && isFinite(audio.duration)) {
        setDuration(Math.round(audio.duration));
      }
    };

    const handleTimeUpdate = () => {
      setCurrentTime(audio.currentTime);
    };

    const handleEnded = () => {
      setIsPlaying(false);
      setCurrentTime(0);
      if (isViewOnce && destroyRef.current) {
        destroyRef.current();
      }
    };

    const handlePause = () => setIsPlaying(false);
    audio.addEventListener('pause', handlePause);
    audio.addEventListener('loadedmetadata', handleLoadedMetadata);
    audio.addEventListener('timeupdate', handleTimeUpdate);
    audio.addEventListener('ended', handleEnded);

    return () => {
      // Leaving the chat / deleting the message must not leave audio
      // playing from a detached element with no UI to stop it.
      audio.pause();
      if (activeAudio === audio) activeAudio = null;
      audio.removeEventListener('pause', handlePause);
      audio.removeEventListener('loadedmetadata', handleLoadedMetadata);
      audio.removeEventListener('timeupdate', handleTimeUpdate);
      audio.removeEventListener('ended', handleEnded);
    };
  }, [isViewOnce]);

  const togglePlay = () => {
    if (isViewOnce && isViewed) return;
    const audio = audioRef.current;
    if (!audio) return;

    if (isPlaying) {
      audio.pause();
      setIsPlaying(false);
    } else {
      if (activeAudio && activeAudio !== audio) activeAudio.pause();
      activeAudio = audio;
      setPlayError('');
      audio.play().then(() => {
        setIsPlaying(true);
      }).catch(() => {
        setIsPlaying(false);
        setPlayError('Could not play this voice note — its format may not be supported on this device.');
      });
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    const audio = audioRef.current;
    if (audio) {
      audio.currentTime = time;
      setCurrentTime(time);
    }
  };

  const toggleSpeed = () => {
    const rates = [1, 1.5, 2];
    const nextIdx = (rates.indexOf(playbackRate) + 1) % rates.length;
    const nextRate = rates[nextIdx];
    setPlaybackRate(nextRate);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextRate;
    }
  };

  // If view-once and already burned
  if (isViewOnce && isViewed) {
    return (
      <div className="flex items-center gap-2.5 px-3 py-2 rounded-xl bg-rose-950/20 border border-rose-900/30 text-xs text-rose-300/80 select-none">
        <Flame className="w-4 h-4 text-rose-400 shrink-0" />
        <span className="text-[11px] italic">1× Voice Note · Destroyed from memory</span>
      </div>
    );
  }

  const progressPercent = duration > 0 ? (currentTime / duration) * 100 : 0;

  return (
    <div className={`p-2.5 rounded-xl border select-none w-full max-w-[280px] sm:max-w-[320px] transition-all ${
      isOwn
        ? 'bg-[#121B24]/90 border-[#3390EC]/30'
        : 'bg-[#17212B] border-[#242F3D]'
    }`}>
      <audio ref={audioRef} src={dataUrl} preload="metadata" />

      {/* Top row: View Once badge */}
      {isViewOnce && (
        <div className="flex items-center gap-1 text-[10px] text-amber-400 mb-1.5 font-semibold">
          <Flame className="w-3 h-3" />
          <span>1× View-Once Voice Note (Self-destructs after playback)</span>
        </div>
      )}

      {/* Main player controls */}
      <div className="flex items-center gap-3">
        {/* Play/Pause Button */}
        <button
          type="button"
          onClick={togglePlay}
          className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 transition-all cursor-pointer shadow-sm ${
            isOwn
              ? 'bg-[#3390EC] hover:bg-[#3390EC]/90 text-black'
              : 'bg-cyan-500 hover:bg-cyan-400 text-black'
          }`}
          aria-label={isPlaying ? 'Pause voice note' : 'Play voice note'}
        >
          {isPlaying ? (
            <Pause className="w-4 h-4 fill-current" />
          ) : (
            <Play className="w-4 h-4 fill-current translate-x-0.5" />
          )}
        </button>

        {/* Waveform / Scrubber */}
        <div className="flex-1 min-w-0 space-y-1">
          {/* Animated Waveform Visualizer Bars */}
          <div className="flex items-center gap-0.5 h-4 px-1">
            {[40, 70, 30, 90, 60, 100, 45, 80, 50, 75, 95, 35, 65, 85, 40, 60].map((height, i) => {
              const barProgress = (i / 16) * 100;
              const isPast = barProgress <= progressPercent;
              return (
                <div
                  key={i}
                  style={{ height: `${height}%` }}
                  className={`w-1 rounded-full transition-colors ${
                    isPast
                      ? isOwn ? 'bg-[#3390EC]' : 'bg-cyan-400'
                      : 'bg-slate-700/60'
                  } ${isPlaying && isPast ? 'animate-pulse' : ''}`}
                />
              );
            })}
          </div>

          <input type="range" min={0} max={duration || 0} step={0.1} value={Math.min(currentTime, duration || 0)}
            onChange={handleSeek} aria-label="Seek voice note"
            className="w-full h-11 accent-[#3390EC] cursor-pointer" />
          {/* Time and Speed */}
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span>
              {formatCallDuration(Math.floor(currentTime))} / {formatCallDuration(duration)}
            </span>

            <button
              type="button"
              onClick={toggleSpeed}
              className="min-w-11 min-h-11 px-2.5 py-2 rounded-full bg-black/40 hover:bg-black/60 text-xs font-bold text-cyan-300 transition-colors cursor-pointer"
              title="Playback speed"
            >
              {playbackRate}x
            </button>
          </div>
        </div>
      </div>
      {playError && <p role="alert" className="mt-1.5 text-[11px] text-rose-400">{playError}</p>}
    </div>
  );
});
