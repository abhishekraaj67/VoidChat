
import React, { useEffect } from 'react';
import { Lock, X, ShieldAlert, EyeOff } from 'lucide-react';
import { useFocusTrap } from '../../hooks/useFocusTrap.ts';

interface ViewOnceModalProps {
  isOpen: boolean;
  onClose: () => void;
  imageUrl: string;
  senderName: string;
  timestamp: number;
}

export const ViewOnceModal: React.FC<ViewOnceModalProps> = ({
  isOpen,
  onClose,
  imageUrl,
  senderName,
}) => {
  const trapRef = useFocusTrap<HTMLDivElement>(isOpen);
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    if (isOpen) {
      document.addEventListener('keydown', handleKeyDown);
      return () => document.removeEventListener('keydown', handleKeyDown);
    }
  }, [isOpen, onClose]);

  // Clean up in-memory blob URLs when unmounting or closing
  useEffect(() => {
    return () => {
      if (imageUrl && imageUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(imageUrl);
        } catch {
          // ignore
        }
      }
    };
  }, [imageUrl]);

  if (!isOpen) return null;

  return (
    <div
      ref={trapRef} tabIndex={-1} id="view-once-modal" role="dialog" aria-modal="true" aria-label={`View once photo from ${senderName}`}
      className="fixed inset-0 z-50 h-[var(--app-height,100dvh)] bg-[#0E1621]/95 backdrop-blur-xl flex flex-col justify-between tc-modal-backdrop select-none animate-in fade-in duration-200"
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Ephemeral Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#242F3D] pb-3">
        <div className="flex items-center gap-2">
          <span className="flex items-center justify-center w-6 h-6 rounded bg-[#3390EC]/10 text-[#3390EC] border border-[#3390EC]/30 text-xs font-bold">
            1×
          </span>
          <div>
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[#FFFFFF]">
              <span>Photo</span>
              <span className="text-[#8B9BAB]">· {senderName}</span>
            </div>
            <div className="text-[10px] text-amber-400/90 flex items-center gap-1">
              <ShieldAlert className="w-3 h-3" />
              <span>Best-effort one-time viewing. In-memory blob purged upon closing.</span>
            </div>
          </div>
        </div>

        <button
          id="close-view-once-btn"
          type="button"
          onClick={onClose}
          className="min-h-11 flex items-center gap-1 px-3.5 py-2 rounded-full bg-[#17212B] hover:bg-rose-950/40 border border-[#242F3D] hover:border-rose-800/50 text-xs text-rose-300 transition-colors cursor-pointer"
          title="Close and destroy media"
        >
          <X className="w-3.5 h-3.5" />
          <span>Close & Destroy</span>
        </button>
      </div>

      {/* Main Image Container */}
      <div className="flex-1 flex items-center justify-center my-4 overflow-hidden relative">
        <img
          src={imageUrl}
          alt="Photo"
          draggable={false}
          className="max-h-full max-w-full object-contain rounded-lg shadow-2xl ring-1 ring-[#242F3D] pointer-events-none"
        />
      </div>

      {/* Ephemeral Footer */}
      <div className="border-t border-[#242F3D] pt-3 flex items-center justify-between text-[11px] text-[#8B9BAB]">
        <div className="flex items-center gap-1.5">
          <Lock className="w-3 h-3 text-[#3390EC]" />
          <span>Photo</span>
        </div>
        <div className="flex items-center gap-1">
          <EyeOff className="w-3 h-3 text-amber-400" />
          <span>Cannot be re-opened once closed.</span>
        </div>
      </div>
    </div>
  );
};
